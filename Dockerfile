FROM debian:bookworm-slim
LABEL org.opencontainers.image.licenses="Apache-2.0"
COPY LICENSE THIRD_PARTY_NOTICES.md docs/third-party-licenses.txt docs/bun-notices.txt /usr/share/doc/querycast/
COPY querycast-linux-x64 /usr/local/bin/querycast
ENV QUERYCAST_HOST=0.0.0.0 QUERYCAST_DATA_DIR=/data QUERYCAST_AUTH=accounts
RUN mkdir /data && chown 10001:10001 /data
USER 10001:10001
VOLUME /data
EXPOSE 8080
ENTRYPOINT ["querycast"]
