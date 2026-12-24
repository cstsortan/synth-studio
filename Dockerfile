# syntax=docker/dockerfile:1

# The Synth studio server: one static Go binary, and a Node helper process it
# starts to run the Faust compiler (the WebAssembly build in @grame/faustwasm,
# the same compiler the studio runs in the browser).

FROM golang:1.26-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
# What the binary embeds (see assets.go), then the server itself.
COPY assets.go ./
COPY docs/song-guide.md docs/
COPY docs/examples/ docs/examples/
COPY src/instruments/ src/instruments/
COPY server/ server/
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/server ./server

FROM node:22-alpine AS modules
WORKDIR /app
COPY package.json package-lock.json ./
# The only runtime dependency in package.json is @grame/faustwasm.
RUN npm ci --omit=dev --ignore-scripts
# Of that package the helper loads dist/esm/index.js and libfaust-wasm/. The
# rest (other builds of the same code, command line tools) is most of its
# size, and a smaller image starts sooner from cold.
RUN cd node_modules/@grame/faustwasm \
 && rm -rf assets scripts src dist/cjs dist/cjs-bundle dist/esm-bundle dist/remote dist/worklet \
 && test -f dist/esm/index.js && test -f libfaust-wasm/libfaust-wasm.wasm

FROM node:22-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY --from=modules /app/node_modules/ node_modules/
COPY server/faustc/worker.mjs server/faustc/worker.mjs
COPY --from=build /out/server bin/server
# Not root: the image's own unprivileged user.
USER node
# Cloud Run sets PORT; this is the default everywhere else.
ENV PORT=8080
EXPOSE 8080
CMD ["/app/bin/server"]
