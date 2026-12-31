# No RUN in the final stage: it copies files only, so one machine can build every platform without emulation.
FROM --platform=$BUILDPLATFORM debian:bookworm-slim AS data
RUN mkdir /data

FROM scratch AS binary-amd64
COPY querycast-linux-x64 /querycast

FROM scratch AS binary-arm64
COPY querycast-linux-arm64 /querycast

FROM binary-${TARGETARCH} AS binary

FROM debian:bookworm-slim
LABEL org.opencontainers.image.licenses="Apache-2.0"
COPY LICENSE THIRD_PARTY_NOTICES.md docs/third-party-licenses.txt docs/bun-notices.txt /usr/share/doc/querycast/
COPY --from=binary /querycast /usr/local/bin/querycast
ENV QUERYCAST_HOST=0.0.0.0 QUERYCAST_DATA_DIR=/data QUERYCAST_AUTH=accounts
COPY --from=data --chown=10001:10001 /data /data
USER 10001:10001
VOLUME /data
EXPOSE 8080
ENTRYPOINT ["querycast"]
