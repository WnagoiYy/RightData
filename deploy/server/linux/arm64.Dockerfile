FROM golang:1.24-bookworm
RUN apt-get update && apt-get install -y --no-install-recommends gcc-aarch64-linux-gnu g++-aarch64-linux-gnu qemu-user \
    && rm -rf /var/lib/apt/lists/*
