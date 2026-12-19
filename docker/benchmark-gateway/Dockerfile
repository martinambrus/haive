# syntax=docker/dockerfile:1.7
# The benchmark egress gateway image: the squid image the sandbox gateway pins by digest, no more.
# Built by scripts/build-benchmark-gateway.mjs, which prints the sha256 image id every benchmark run
# pins and creates from with --pull never. No default for the base: an unpinned build cannot happen.
ARG SQUID_IMAGE
FROM ${SQUID_IMAGE}
ARG SQUID_IMAGE
LABEL org.opencontainers.image.title="haive-benchmark-gateway" \
      haive.benchmark.gateway.base="${SQUID_IMAGE}"
HEALTHCHECK NONE
