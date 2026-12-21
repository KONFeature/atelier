# Atelier - dev-security-full image
# Extends dev-security with the heavy, opt-in security tooling kept out of
# dev-security: hashcat with a CPU OpenCL runtime, a JRE and apktool for
# Android/Java tooling, and mitmproxy. Same contract as dev-security: the
# image itself stays unprivileged (no sudo, no daemon started).
#
# Build: docker build -t atelier/dev-security-full .
# Requires: atelier/dev-security image to be built first.

FROM atelier/dev-security:latest

USER root
# Build-time curl retries, set up in dev-base.
ARG CURL_HOME=/etc/curl-build

# hashcat has no OpenCL runtime of its own and the sandbox has no GPU:
# pocl-opencl-icd gives it a CPU device. default-jre-headless is what apktool
# (and Java tools an agent installs, e.g. ysoserial/jadx) needs.
RUN apt-get update && apt-get install -y --no-install-recommends \
    hashcat \
    pocl-opencl-icd \
    default-jre-headless \
    apktool \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/* /tmp/* /var/tmp/* \
    && rm -rf /usr/share/doc /usr/share/man /usr/share/info /usr/share/lintian \
    && rm -rf /var/cache/apt

# mitmproxy is not packaged in Debian trixie: install it with pipx into
# /opt (root-global, outside $HOME), so every sandbox user can run it and the
# boot-time home rebuild doesn't hide it. Scope PIPX_HOME to this step only:
# at runtime `dev`'s own pipx must keep installing into its home.
RUN PIPX_HOME=/opt/pipx PIPX_BIN_DIR=/usr/local/bin pipx install mitmproxy

USER dev
CMD ["/bin/bash"]
