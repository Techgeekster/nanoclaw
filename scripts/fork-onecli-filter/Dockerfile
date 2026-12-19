# Fork (FORK-README "Egress filter in front of OneCLI"): NanoClaw's egress front
# as its own image. One static binary, no shell, no package manager, no Iron.
#
# Build context (assembled by scripts/fork-onecli-filter-setup.ts): the pinned
# Iron Proxy source, which the front imports its gRPC message types from, with
# .claude/skills/add-iron-proxy/front-proxy copied in as _front-proxy.
#
# Both bases are pinned by digest. To move one: pull the tag, read the digest
# with `docker image inspect <tag> --format '{{index .RepoDigests 0}}'`, and
# change it here on purpose.
FROM golang:1.26.1-bookworm@sha256:ab3d6955bbc813a0f3fdf220c1d817dd89c0b3f283777db8ece4a32fe7858edd AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
# The image is not built unless the front's own tests pass.
RUN cd _front-proxy \
 && test -z "$(gofmt -l .)" \
 && go vet -mod=readonly ./... \
 && go test -mod=readonly ./... \
 && CGO_ENABLED=0 go build -mod=readonly -trimpath -ldflags="-s -w" -o /out/nanoclaw-egress-front .

FROM gcr.io/distroless/static-debian12:nonroot@sha256:afa5c872c891853ca7fcf1f12c3edb23f7eeef36189728842dd51042ff57f7ab
COPY --from=build /out/nanoclaw-egress-front /usr/local/bin/nanoclaw-egress-front
# Setup runs it as the host user (to read the 0600 material and reach the
# approval socket); this default is for anyone who runs the image bare.
USER 65532:65532
ENTRYPOINT ["/usr/local/bin/nanoclaw-egress-front", "--config", "/etc/nanoclaw-front/front.json"]
