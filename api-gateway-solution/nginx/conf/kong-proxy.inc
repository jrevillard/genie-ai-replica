# The proxy settings every Kong route shares: the forwarded-header set and
# the timeouts. A location that needs more than this — the websocket
# handshake, an SSE read timeout — adds its own directives after the
# include.
#
# The Kong address is an nginx variable set in the server block, so it is
# resolved at request time and nginx starts even when the Kong container is
# not up yet. The public HTTPS port is a variable for the same reason: the
# host may publish the container on another port than the one it listens on.
#
# Note: when proxy_pass uses a variable, nginx does NOT perform path
# prefix substitution — the full request URI is forwarded as-is.
proxy_pass http://$kong_addr;
proxy_http_version 1.1;
proxy_set_header Host $host;
proxy_set_header X-Real-IP $remote_addr;
proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
proxy_set_header X-Forwarded-Proto $scheme;
proxy_set_header X-Forwarded-Host $host;
proxy_set_header X-Forwarded-Port $https_port;
# 3600s matches the Kong-side timeouts for the same traffic (the `okf-import`
# and `express-api` services both declare read/write_timeout = 3600000ms). The
# 300s this used to carry was LOWER than the upstream it fronts, so the edge
# timed out first and the caller saw a 504 that the upstream never sent.
#
# It bites on the long-running POSTs: an OKF Studio bundle import parses and
# persists 8k-10k concepts inline before responding 202, measured at 8-9.5
# minutes for the batch-001 bundles. At 300s nginx closed the upstream socket
# (Kong logged 499) and returned its own 504, even though the import itself
# completed server-side with zero errors — the caller was told "failed" for a
# job that had already succeeded.
#
# Do NOT lower this below Kong's 3600000ms: the edge must never be the layer
# that gives up first.
proxy_connect_timeout 300s;
proxy_read_timeout 3600s;
proxy_send_timeout 3600s;
