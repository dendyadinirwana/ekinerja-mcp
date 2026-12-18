#!/usr/bin/env python3
"""e-Kinerja BKN API transport for the Muse VM.

The Bearer credential stays in Muse's Secure Vault. This module only
attaches the dynamic-credential surrogate; it never reads, prints, or stores
the real token. Non-GET requests perform the Laravel Sanctum CSRF handshake
first, matching the behaviour of the upstream Node MCP server.
"""
import http.cookiejar
import json
import sys
import urllib.error
import urllib.parse
import urllib.request

sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
from dynamic_credentials import add_surrogate_to_request  # noqa: E402

BASE = "https://kinerja.bkn.go.id"
ALLOWED = ["kinerja.bkn.go.id"]
CREDENTIAL = "custom.ekinerja-bkn"
USER_AGENT = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36"
)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise RuntimeError("redirect refused, verify the endpoint")


def _headers(body_present):
    headers = {
        "Accept": "application/json, text/plain, */*",
        "User-Agent": USER_AGENT,
    }
    if body_present:
        headers["Content-Type"] = "application/json"
    return headers


def _sanctum_handshake(opener, jar):
    req = urllib.request.Request(BASE + "/sanctum/csrf-cookie", method="GET")
    for key, value in _headers(False).items():
        req.add_header(key, value)
    add_surrogate_to_request(req, CREDENTIAL, allowed_hosts=ALLOWED)
    with opener.open(req, timeout=30) as resp:
        resp.read()

    xsrf_token = None
    cookie_parts = []
    for cookie in jar:
        if cookie.domain.endswith("kinerja.bkn.go.id"):
            cookie_parts.append(f"{cookie.name}={cookie.value}")
            if cookie.name == "XSRF-TOKEN":
                xsrf_token = urllib.parse.unquote(cookie.value)
    # Bearer-authenticated API calls may not need CSRF at all; the upstream
    # Node server also proceeds when the handshake returns no XSRF cookie.
    return "; ".join(cookie_parts), xsrf_token


def _decode(raw):
    text = raw.decode("utf-8", errors="replace")
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        return text


def request(method, path, body=None):
    """Call the e-Kinerja API and return (status, decoded_body).

    `body` may be bytes, a JSON-serialisable object, or None.
    """
    method = method.upper()
    if not path.startswith("/"):
        raise ValueError("path must start with /")
    if body is not None and not isinstance(body, (bytes, bytearray)):
        body = json.dumps(body, ensure_ascii=False).encode("utf-8")

    jar = http.cookiejar.CookieJar()
    opener = urllib.request.build_opener(
        NoRedirect(), urllib.request.HTTPCookieProcessor(jar)
    )
    headers = _headers(body is not None)
    if method != "GET":
        cookie_header, xsrf_token = _sanctum_handshake(opener, jar)
        if cookie_header:
            headers["Cookie"] = cookie_header
        if xsrf_token:
            headers["X-XSRF-TOKEN"] = xsrf_token
        headers["Referer"] = BASE + "/"

    req = urllib.request.Request(BASE + path, data=body, method=method, headers=headers)
    add_surrogate_to_request(req, CREDENTIAL, allowed_hosts=ALLOWED)
    try:
        with opener.open(req, timeout=30) as resp:
            return resp.status, _decode(resp.read())
    except urllib.error.HTTPError as exc:
        return exc.code, _decode(exc.read())
