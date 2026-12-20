# syntax=docker/dockerfile:1.7
# The benchmark retrieval image: a node base pinned by digest plus one bundled file. Built by
# scripts/build-benchmark-retrieval.mjs, which bundles the entry on the host and prints the sha256
# image id. No default for the base: an unpinned build cannot happen.
ARG NODE_IMAGE
FROM ${NODE_IMAGE}
ARG NODE_IMAGE
LABEL org.opencontainers.image.title="haive-benchmark-retrieval" \
      haive.benchmark.retrieval.base="${NODE_IMAGE}"
RUN mkdir -p /app && chmod 0755 /app
COPY --chown=0:0 --chmod=0444 retrieval.mjs /app/retrieval.mjs
USER 65534:65534
ENTRYPOINT ["node","/app/retrieval.mjs"]
HEALTHCHECK NONE
