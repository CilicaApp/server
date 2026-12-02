# Builds the single cilica-server binary, then runs it on a minimal, non-root base image.
#
# The web editor isn't built in: the server downloads it from the Cilica app's GitHub releases when
# an admin turns it on. Remote scheduled tasks need the task runner (`cilica-task-runner`), built
# from the Cilica app's repository. Pass it as a named build context and it is built and installed
# beside the server:
#   docker build --build-context cilica-app=../Cilica .
# Without it the image has no runner, and the server doesn't offer remote tasks.
FROM scratch AS cilica-app

FROM rust:1-bookworm AS runner
COPY --from=cilica-app / /app
WORKDIR /app
RUN mkdir -p /out && if [ -f Cargo.toml ]; then \
      cargo build --release --locked -p cilica-runner && cp target/release/cilica-task-runner /out/; \
    fi

FROM oven/bun:1.4 AS build
WORKDIR /src
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY . .
RUN bun run build
# The data folder, created here so the runtime image can hand it to its non-root user. A new
# volume mounted at /data takes this folder's owner, so the server can write files there: blobs,
# and the web editor it downloads from GitHub when an admin turns it on (under blobs/web-editor).
RUN mkdir -p /out-data/blobs

FROM gcr.io/distroless/cc-debian12:nonroot
WORKDIR /app
COPY --from=build /src/dist/cilica-server /app/cilica-server
COPY --from=runner /out/ /app/
COPY --from=build --chown=nonroot:nonroot /out-data /data
ENV NODE_ENV=production CILICA_STORAGE_DIR=/data/blobs CILICA_PORT=8080
VOLUME /data
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s CMD ["/app/cilica-server", "healthcheck"]
ENTRYPOINT ["/app/cilica-server"]
CMD ["serve"]
