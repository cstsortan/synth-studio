// The kit on WebGPU: grains live in a storage buffer that a compute shader
// moves in place, and everything is drawn into floating-point pictures.

import { GLOBALS_FLOATS, SERIES_FLOATS, scatter, wgslDrawHead, wgslSimHead } from "./kit.ts";
import type { Draw, DrawOptions, Kit, Rgba, Sim, Target } from "./kit.ts";

const HDR: GPUTextureFormat = "rgba16float";

interface GpuTarget extends Target {
  view: GPUTextureView;
  texture: GPUTexture;
  id: number;
}

const ADD: GPUBlendState = { color: { srcFactor: "one", dstFactor: "one" }, alpha: { srcFactor: "one", dstFactor: "one" } };

export class GpuKit implements Kit {
  readonly name = "WebGPU";
  readonly globals = new Float32Array(GLOBALS_FLOATS);
  readonly series = new Float32Array(SERIES_FLOATS);
  readonly canvas: HTMLCanvasElement;
  readonly grains: number;

  private readonly device: GPUDevice;
  private readonly context: GPUCanvasContext;
  private readonly format: GPUTextureFormat;
  private readonly globalsBuffer: GPUBuffer;
  private readonly seriesBuffer: GPUBuffer;
  private readonly grainBuffer: GPUBuffer;
  private readonly simLayout: GPUBindGroupLayout;
  private readonly simBind: GPUBindGroup;
  private readonly drawLayout: GPUBindGroupLayout;
  private readonly sampler: GPUSampler;
  private readonly blank: GpuTarget;
  private readonly targets = new Map<string, GpuTarget>();
  private readonly sims = new Map<Sim, GPUComputePipeline>();
  private readonly modules = new Map<Draw, GPUShaderModule>();
  private readonly pipelines = new Map<Draw, Map<string, GPURenderPipeline>>();
  private binds = new Map<string, GPUBindGroup>();
  private ids = 0;
  private encoder: GPUCommandEncoder | null = null;
  private current: { pass: GPURenderPassEncoder; format: GPUTextureFormat } | null = null;

  /** Resolves to null where WebGPU is missing or will not start. `random` scatters the sand. */
  static async create(canvas: HTMLCanvasElement, grains: number, onLost: () => void, random: () => number): Promise<GpuKit | null> {
    if (!navigator.gpu) return null;
    try {
      const adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
      if (!adapter) return null;
      const device = await adapter.requestDevice();
      const context = canvas.getContext("webgpu");
      if (!context) return null;
      const format = navigator.gpu.getPreferredCanvasFormat();
      context.configure({ device, format, alphaMode: "opaque" });
      void device.lost.then((info) => {
        if (info.reason !== "destroyed") onLost();
      });
      return new GpuKit(canvas, device, context, format, grains, random);
    } catch (err) {
      console.error("WebGPU set-up failed:", err);
      return null;
    }
  }

  private constructor(canvas: HTMLCanvasElement, device: GPUDevice, context: GPUCanvasContext, format: GPUTextureFormat, grains: number, random: () => number) {
    this.canvas = canvas;
    this.device = device;
    this.context = context;
    this.format = format;
    this.grains = grains;

    const start = scatter(grains, random);
    this.grainBuffer = device.createBuffer({ size: start.byteLength, usage: GPUBufferUsage.STORAGE, mappedAtCreation: true });
    new Float32Array(this.grainBuffer.getMappedRange()).set(start);
    this.grainBuffer.unmap();
    this.globalsBuffer = device.createBuffer({ size: this.globals.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.seriesBuffer = device.createBuffer({ size: this.series.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });

    const all = GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT;
    this.simLayout = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
      ],
    });
    this.simBind = device.createBindGroup({ layout: this.simLayout, entries: [{ binding: 0, resource: { buffer: this.globalsBuffer } }, { binding: 1, resource: { buffer: this.grainBuffer } }] });
    this.drawLayout = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: all, buffer: { type: "uniform" } },
        { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage" } },
        { binding: 2, visibility: all, sampler: {} },
        { binding: 3, visibility: all, texture: {} },
        { binding: 4, visibility: all, texture: {} },
        { binding: 5, visibility: GPUShaderStage.VERTEX, buffer: { type: "uniform" } },
      ],
    });
    this.sampler = device.createSampler({ magFilter: "linear", minFilter: "linear" });
    this.blank = this.make(1, 1);
  }

  private make(w: number, h: number): GpuTarget {
    const texture = this.device.createTexture({ size: [w, h], format: HDR, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
    return { w, h, texture, view: texture.createView(), id: this.ids++ };
  }

  target(key: string, w: number, h: number): Target {
    w = Math.max(1, Math.round(w));
    h = Math.max(1, Math.round(h));
    const had = this.targets.get(key);
    if (had && had.w === w && had.h === h) return had;
    had?.texture.destroy();
    this.binds = new Map();
    const made = this.make(w, h);
    this.targets.set(key, made);
    return made;
  }

  begin(): void {
    this.device.queue.writeBuffer(this.globalsBuffer, 0, this.globals);
    this.device.queue.writeBuffer(this.seriesBuffer, 0, this.series);
    this.encoder = this.device.createCommandEncoder();
  }

  simulate(sim: Sim): void {
    let pipeline = this.sims.get(sim);
    if (!pipeline) {
      pipeline = this.device.createComputePipeline({
        layout: this.device.createPipelineLayout({ bindGroupLayouts: [this.simLayout] }),
        compute: { module: this.device.createShaderModule({ code: wgslSimHead + sim.wgsl }), entryPoint: "simulate" },
      });
      this.sims.set(sim, pipeline);
    }
    const pass = this.encoder!.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, this.simBind);
    pass.dispatchWorkgroups(Math.ceil(this.grains / 64));
    pass.end();
  }

  pass(to: Target | null, clear: Rgba | null, body: () => void): void {
    const view = to ? (to as GpuTarget).view : this.context.getCurrentTexture().createView();
    const pass = this.encoder!.beginRenderPass({ colorAttachments: [{ view, loadOp: clear ? "clear" : "load", storeOp: "store", clearValue: clear ?? undefined }] });
    this.current = { pass, format: to ? HDR : this.format };
    body();
    pass.end();
    this.current = null;
  }

  draw(prog: Draw, o: DrawOptions): void {
    const { pass, format } = this.current!;
    const blend = o.blend ?? "none";
    const key = `${blend}|${o.strip ? 1 : 0}|${format}`;
    let made = this.pipelines.get(prog);
    if (!made) this.pipelines.set(prog, (made = new Map()));
    let pipeline = made.get(key);
    if (!pipeline) {
      let module = this.modules.get(prog);
      if (!module) this.modules.set(prog, (module = this.device.createShaderModule({ code: wgslDrawHead + prog.wgsl })));
      pipeline = this.device.createRenderPipeline({
        layout: this.device.createPipelineLayout({ bindGroupLayouts: [this.drawLayout] }),
        vertex: { module, entryPoint: prog.vs === undefined ? "screenVs" : "vs" },
        fragment: { module, entryPoint: "fs", targets: [{ format, blend: blend === "add" ? ADD : undefined }] },
        primitive: { topology: o.strip ? "triangle-strip" : "triangle-list" },
      });
      made.set(key, pipeline);
    }
    const a = (o.tex?.[0] as GpuTarget | null | undefined) ?? this.blank;
    const b = (o.tex?.[1] as GpuTarget | null | undefined) ?? this.blank;
    const bindKey = `${a.id}|${b.id}`;
    let bind = this.binds.get(bindKey);
    if (!bind) {
      bind = this.device.createBindGroup({
        layout: this.drawLayout,
        entries: [
          { binding: 0, resource: { buffer: this.globalsBuffer } },
          { binding: 1, resource: { buffer: this.grainBuffer } },
          { binding: 2, resource: this.sampler },
          { binding: 3, resource: a.view },
          { binding: 4, resource: b.view },
          { binding: 5, resource: { buffer: this.seriesBuffer } },
        ],
      });
      this.binds.set(bindKey, bind);
    }
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bind);
    pass.draw(o.verts, o.grains ? this.grains : (o.instances ?? 1));
  }

  end(): void {
    this.device.queue.submit([this.encoder!.finish()]);
    this.encoder = null;
  }

  async ready(picture: () => void): Promise<boolean> {
    // A shader that will not compile says so here, not where it was made
    this.device.pushErrorScope("validation");
    picture();
    const error = await this.device.popErrorScope();
    if (error) console.error("WebGPU set-up failed:", error.message);
    return !error;
  }

  destroy(): void {
    this.device.destroy();
  }
}
