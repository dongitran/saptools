FROM cloudfoundry/cli:8.19.0@sha256:ba479824f0fa59ab589e9bb0db451614de1266e5c2b9044b0e3ed2ec40241915 AS upstream

FROM scratch
COPY --from=upstream --chmod=0755 /usr/local/bin/cf8 /cf8
