# Builds the single cilica-server binary, then runs it on a minimal, non-root base image.
FROM oven/bun:1.4 AS build
WORKDIR /src
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY . .
RUN bun run build

FROM gcr.io/distroless/cc-debian12:nonroot
WORKDIR /app
COPY --from=build /src/dist/cilica-server /app/cilica-server
ENV CILICA_STORAGE_DIR=/data/blobs CILICA_PORT=8080
VOLUME /data
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s CMD ["/app/cilica-server", "healthcheck"]
ENTRYPOINT ["/app/cilica-server"]
CMD ["serve"]
