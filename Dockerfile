FROM --platform=$BUILDPLATFORM golang:1.27.5-alpine@sha256:116c17d8c68fa18fe4d06e6701246279c4640780f2b45d91282fa33b3bc8e3b1 AS deps
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download && go mod verify
ARG TARGETOS TARGETARCH
ENV CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH
ARG VERSION=dev
ARG REVISION=local

FROM deps AS build-api
COPY cmd/server/ cmd/server/
COPY internal/ internal/
RUN --mount=type=cache,target=/root/.cache/go-build go build -trimpath -buildvcs=false \
    -ldflags="-s -w -X main.version=$VERSION -X main.revision=$REVISION" -o /out/app ./cmd/server

FROM deps AS build-gateway
COPY cmd/gateway/ cmd/gateway/
RUN --mount=type=cache,target=/root/.cache/go-build go build -trimpath -buildvcs=false -ldflags="-s -w" -o /out/app ./cmd/gateway

FROM --platform=$BUILDPLATFORM node:24-alpine@sha256:0b019592717d952c939500c73f855a8441f7b6d0b9ad4b4cdcaf086c7de477c4 AS web
WORKDIR /src
COPY web/package*.json ./
RUN npm ci --no-audit --no-fund
COPY web/ ./
RUN npm run build

FROM scratch AS base
ARG VERSION=dev
ARG REVISION=local
LABEL org.opencontainers.image.source=https://github.com/Azamat-1/ticket-drop \
      org.opencontainers.image.version=$VERSION org.opencontainers.image.revision=$REVISION
USER 65532:65532
EXPOSE 8080
HEALTHCHECK --interval=3s --timeout=2s --start-period=4s --retries=3 CMD ["/app","healthcheck"]
ENTRYPOINT ["/app"]

FROM base AS gateway
LABEL org.opencontainers.image.title=ticketdrop-gateway
COPY --from=build-gateway /out/app /app
COPY --from=web /src/dist /www

FROM base AS api
LABEL org.opencontainers.image.title=ticketdrop-api
COPY --from=build-api /out/app /app
