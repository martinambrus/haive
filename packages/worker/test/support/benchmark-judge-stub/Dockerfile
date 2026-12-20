ARG NODE_IMAGE
FROM ${NODE_IMAGE}
COPY --chmod=0555 claude.mjs /usr/local/bin/claude
WORKDIR /haive/workdir
USER 1000:1000
