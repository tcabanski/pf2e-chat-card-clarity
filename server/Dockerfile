FROM golang:1.27.5-bookworm AS build
WORKDIR /src
ENV CGO_ENABLED=0 GOTOOLCHAIN=local
COPY go.mod go.sum ./
RUN ["go", "mod", "download"]
COPY *.go prompt.txt guardrails.txt ./
RUN ["go", "build", "-trimpath", "-o", "/clarity", "."]
RUN ["install", "-d", "-m", "0700", "-o", "65532", "-g", "65532", "/rootfs/data"]

FROM scratch
COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=build --chown=65532:65532 /rootfs/ /
WORKDIR /app
COPY --from=build /clarity /app/clarity
USER 65532:65532
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s --start-period=15s --retries=3 CMD ["/app/clarity", "healthcheck"]
ENTRYPOINT ["/app/clarity"]
