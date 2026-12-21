# Atelier - dev-security image
# Extends dev-base with Docker Engine and OS-level security tools. This is the
# base for sandboxes that run the `security` toolbox, which grants sudo (a
# sudoers file), runs dockerd as a root process (`atelier-dockerd`, below) and
# marks the sandbox privileged with internet-only egress. The image itself
# stays unprivileged: no passwordless sudo is baked in, and nothing starts
# dockerd on its own.
#
# What goes here is what a security agent can always count on: stable tools
# from Debian that rarely change and need root to install (apt installs are
# lost on pause). Fast-moving tools (nuclei, httpx, ffuf, ...) come from the
# toolbox's toolset instead, so they can be refreshed without rebuilding the
# image.
#
# Build: docker build -t atelier/dev-security .
# Requires: atelier/dev-base image to be built first.

FROM atelier/dev-base:latest

USER root
# Build-time curl retries, set up in dev-base.
ARG CURL_HOME=/etc/curl-build

# Docker Engine from Docker's own Debian repository, for the base image's
# codename. iptables: dockerd programs its bridge networking with it.
RUN . /etc/os-release \
    && install -m 0755 -d /etc/apt/keyrings \
    && curl -fsSL https://download.docker.com/linux/debian/gpg \
         -o /etc/apt/keyrings/docker.asc \
    && chmod a+r /etc/apt/keyrings/docker.asc \
    && printf 'Types: deb\nURIs: https://download.docker.com/linux/debian\nSuites: %s\nComponents: stable\nSigned-By: /etc/apt/keyrings/docker.asc\n' \
         "${VERSION_CODENAME}" > /etc/apt/sources.list.d/docker.sources \
    && apt-get update && apt-get install -y --no-install-recommends \
    docker-ce \
    docker-ce-cli \
    containerd.io \
    docker-buildx-plugin \
    docker-compose-plugin \
    iptables \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/* /tmp/* /var/tmp/* \
    && rm -rf /usr/share/doc /usr/share/man /usr/share/info /usr/share/lintian \
    && rm -rf /var/cache/apt

# Docker's data lives on /data, the sandbox's ext4 block disk: overlay2 works
# there and not on the container's virtio-fs rootfs, and /data is what
# survives a pause. The socket belongs to `dev`'s own group, so `dev` reaches
# the root dockerd the toolbox runs without sudo: what the agent starts as
# `dev` (the harness, hooks, exec) drops to uid/gid 1000 with no
# supplementary groups, so membership of the docker group would only reach
# SSH logins. `dev` still joins it for tools that check the group.
RUN mkdir -p /etc/docker \
    && printf '{\n  "data-root": "/data/docker",\n  "group": "dev"\n}\n' > /etc/docker/daemon.json \
    && usermod -aG docker dev
# dockerd with its bridges sized to the pod's MTU (see the script).
COPY rootfs/usr/local/bin/atelier-dockerd /usr/local/bin/atelier-dockerd
RUN chmod 755 /usr/local/bin/atelier-dockerd

# OS-level security tools from Debian, the [--no-install-recommends] slice
# an agent can always count on. Network: nmap (nmap + nping; ncat is its own
# package), ncat, netcat-openbsd (nc), socat, tcpdump, tshark, masscan, hping3,
# arp-scan, bind9-dnsutils (dig, nslookup; `dnsutils` is only a virtual
# package in trixie), dnsrecon, whois, traceroute, proxychains4. Binaries:
# gdb, strace, ltrace, binutils, file, xxd, patchelf, valgrind. Web, TLS and
# password testing: sqlmap, hydra, medusa, john, sslscan, testssl.sh, nikto,
# whatweb, wafw00f, gobuster, wfuzz, dirb, dirsearch. SMB/AD/SNMP: smbclient,
# ldap-utils, smbmap, nbtscan, onesixtyone, snmp. Exploitation and scripting:
# python3-pwntools (pwn), checksec, python3-ropgadget, python3-capstone,
# python3-impacket (impacket-*) and python3-venv/pipx for installs into the
# home. Forensics/firmware: binwalk, foremost, sleuthkit, libimage-exiftool-perl.
# Heavy opt-in tooling (hashcat + OpenCL runtime, JRE, apktool, mitmproxy) lives
# in dev-security-full instead, which extends this image.
RUN apt-get update && apt-get install -y --no-install-recommends \
    nmap \
    ncat \
    netcat-openbsd \
    socat \
    tcpdump \
    tshark \
    masscan \
    hping3 \
    arp-scan \
    bind9-dnsutils \
    dnsrecon \
    whois \
    traceroute \
    proxychains4 \
    gdb \
    strace \
    ltrace \
    binutils \
    file \
    xxd \
    patchelf \
    valgrind \
    python3-venv \
    pipx \
    sqlmap \
    hydra \
    medusa \
    john \
    sslscan \
    testssl.sh \
    nikto \
    whatweb \
    wafw00f \
    gobuster \
    wfuzz \
    dirb \
    dirsearch \
    smbclient \
    ldap-utils \
    smbmap \
    nbtscan \
    onesixtyone \
    snmp \
    python3-pwntools \
    checksec \
    python3-ropgadget \
    python3-capstone \
    python3-impacket \
    binwalk \
    foremost \
    sleuthkit \
    libimage-exiftool-perl \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/* /tmp/* /var/tmp/* \
    && rm -rf /usr/share/doc /usr/share/man /usr/share/info /usr/share/lintian \
    && rm -rf /var/cache/apt

USER dev
CMD ["/bin/bash"]
