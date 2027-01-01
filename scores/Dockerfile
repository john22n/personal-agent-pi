FROM scratch
COPY ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY scores /scores
USER 1000:1000
ENTRYPOINT ["/scores"]
