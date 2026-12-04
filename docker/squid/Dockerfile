FROM debian:bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends squid ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && mkdir -p /var/log/squid /var/spool/squid /run/squid \
  && chown -R proxy:proxy /var/log/squid /var/spool/squid /run/squid

COPY docker/squid/squid.conf /etc/squid/squid.conf

RUN squid -k parse -f /etc/squid/squid.conf

USER proxy
EXPOSE 3128

CMD ["squid", "-N", "-f", "/etc/squid/squid.conf"]
