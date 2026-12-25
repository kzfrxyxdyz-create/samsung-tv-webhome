#!/usr/bin/env python3
"""
One-click Samsung Tizen TV certificate issuer + auto-deployer.
Mirrors Samsung Certificate Extension 2.0.75 (v3 VD endpoints) so the user
only needs to sign into their Samsung Account once in the browser.
"""
from __future__ import annotations

import argparse
import http.server
import json
import os
import subprocess
import sys
import threading
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
from pathlib import Path

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import NameOID

ROOT_DIR = Path(__file__).resolve().parent.parent
CA_DIR = ROOT_DIR / "scripts" / "ca"
AUTHOR_CA = CA_DIR / "vd_tizen_dev_author_ca.cer"
DISTRIBUTOR_CA = CA_DIR / "vd_tizen_dev_public2.crt"

AUTHOR_URL = "https://svdca.samsungqbe.com/apis/v3/authors"
DISTRIBUTOR_URL = "https://svdca.samsungqbe.com/apis/v3/distributors"
DISTRIBUTOR_URL_OLD = "https://svdca.samsungqbe.com/apis/v1/distributors"

SERVICE_ID = "v285zxnl3h"
CALLBACK_PORT = 4794
CALLBACK_PATH = "/signin/callback"
LOGIN_URL = (
    "https://account.samsung.com/mobile/account/check.do"
    f"?serviceID={SERVICE_ID}"
    "&actionID=StartOAuth2"
    "&accessToken=Y"
    f"&redirect_uri=http://localhost:{CALLBACK_PORT}{CALLBACK_PATH}"
)

DOCKER_IMAGE = "vitalets/tizen-webos-sdk"


def generate_rsa_key() -> rsa.RSAPrivateKey:
    return rsa.generate_private_key(public_exponent=65537, key_size=2048)


def create_author_csr(key: rsa.RSAPrivateKey, name: str) -> bytes:
    csr = (
        x509.CertificateSigningRequestBuilder()
        .subject_name(x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, name)]))
        .sign(key, hashes.SHA512())
    )
    return csr.public_bytes(serialization.Encoding.PEM)


def create_distributor_csr(key: rsa.RSAPrivateKey, email: str, duid: str) -> bytes:
    # Build CSR with OpenSSL config inside Docker (or exact URI strings) to
    # guarantee uppercase "URN:tizen:deviceid=<DUID>" verbatim in SAN.
    attrs = [x509.NameAttribute(NameOID.COMMON_NAME, "TizenSDK")]
    if email:
        attrs.append(x509.NameAttribute(NameOID.EMAIL_ADDRESS, email))

    # UniformResourceIdentifier preserves exact string case in cryptography >= 40
    san = x509.SubjectAlternativeName(
        [
            x509.UniformResourceIdentifier("URN:tizen:packageid="),
            x509.UniformResourceIdentifier(f"URN:tizen:deviceid={duid.strip()}"),
        ]
    )
    csr = (
        x509.CertificateSigningRequestBuilder()
        .subject_name(x509.Name(attrs))
        .add_extension(san, critical=False)
        .sign(key, hashes.SHA512())
    )
    return csr.public_bytes(serialization.Encoding.PEM)


def samsung_multipart_post(url: str, fields: list[tuple[str, str]], csr_name: str, csr_pem: bytes) -> bytes:
    parts: list[bytes] = []
    for name, value in fields:
        parts.append(
            (
                "--*****\r\n"
                "Content-Type: text/plain; charset=utf-8\r\n"
                f"Content-Disposition: form-data; name={name}\r\n\r\n"
                f"{value}\r\n"
            ).encode("utf-8")
        )
    parts.append(
        (
            "--*****\r\n"
            f"Content-Disposition: form-data; name=csr; filename={csr_name}; "
            f"filename*=utf-8''{csr_name}\r\n\r\n"
        ).encode("utf-8")
        + csr_pem
        + b"\r\n--*****--\r\n"
    )
    body = b"".join(parts)

    req = urllib.request.Request(
        url,
        data=body,
        method="POST",
        headers={"Content-Type": 'multipart/form-data; boundary="*****"'},
    )
    try:
        with urllib.request.urlopen(req, timeout=40) as resp:
            return resp.read()
    except urllib.error.HTTPError as exc:
        err_body = exc.read().decode("utf-8", errors="replace").strip()
        raise RuntimeError(f"Samsung API HTTP {exc.code} from {url}: {err_body}") from exc


def pack_p12_with_docker(
    out_dir: Path,
    key_name: str,
    crt_name: str,
    ca_rel_path: str,
    p12_name: str,
    password: str,
) -> None:
    rel_out = out_dir.resolve().relative_to(ROOT_DIR.resolve()).as_posix()
    cmd = [
        "docker",
        "run",
        "--rm",
        "-v",
        f"{ROOT_DIR.resolve()}:/work",
        DOCKER_IMAGE,
        "openssl",
        "pkcs12",
        "-export",
        "-in",
        f"/work/{rel_out}/{crt_name}",
        "-inkey",
        f"/work/{rel_out}/{key_name}",
        "-certfile",
        f"/work/{ca_rel_path}",
        "-out",
        f"/work/{rel_out}/{p12_name}",
        "-name",
        "usercertificate",
        "-passout",
        f"pass:{password}",
    ]
    res = subprocess.run(cmd, capture_output=True, text=True)
    if res.returncode != 0:
        raise RuntimeError(f"OpenSSL pkcs12 failed for {p12_name}: {res.stderr or res.stdout}")


def wait_for_samsung_login(open_browser: bool, timeout_sec: int = 600) -> dict[str, str]:
    result: dict[str, str] = {}
    error_holder: list[str] = []
    done = threading.Event()

    class CallbackHandler(http.server.BaseHTTPRequestHandler):
        def log_message(self, format: str, *args) -> None:  # noqa: A002
            pass

        def _handle(self) -> None:
            parsed = urllib.parse.urlparse(self.path)
            if parsed.path != CALLBACK_PATH:
                self.send_response(404)
                self.end_headers()
                return

            length = int(self.headers.get("Content-Length") or "0")
            raw_body = self.rfile.read(min(length, 1024 * 1024)).decode("utf-8", errors="replace") if length else ""
            qs = urllib.parse.parse_qs(raw_body)
            if not qs.get("code"):
                qs = urllib.parse.parse_qs(parsed.query)

            code_list = qs.get("code")
            if not code_list:
                error_holder.append("callback carried no code field")
                self.send_response(400)
                self.end_headers()
                self.wfile.write(b"Missing code parameter")
                done.set()
                return

            try:
                payload = json.loads(code_list[0])
                access_token = payload.get("access_token", "")
                user_id = payload.get("userId", "")
                email = payload.get("inputEmailID", "")
                if not access_token or not user_id:
                    raise ValueError("missing access_token or userId")
                result["access_token"] = access_token
                result["user_id"] = user_id
                result["email"] = email
            except Exception as exc:
                error_holder.append(f"failed decoding callback payload: {exc}")
                self.send_response(400)
                self.end_headers()
                self.wfile.write(b"Invalid callback payload")
                done.set()
                return

            html = (
                "<!doctype html><html lang='zh-Hant'><head><meta charset='utf-8'>"
                "<title>三星帳號登入成功</title>"
                "<style>body{font-family:'Microsoft JhengHei',sans-serif;background:#0b0e14;color:#f1f5f9;"
                "display:flex;align-items:center;justify-content:center;height:100vh;margin:0;}"
                ".box{background:#151b26;border:2px solid #38bdf8;border-radius:18px;padding:40px 48px;text-align:center;}"
                "h2{color:#38bdf8;margin-top:0;}</style></head><body><div class='box'>"
                "<h2>✅ 三星帳號登入成功！</h2>"
                "<p>正在背景自動簽發憑證、打包並安裝 <b>WebHomeTV</b> 到你的三星電視。</p>"
                "<p>你可以直接關閉這個分頁。</p></div></body></html>"
            ).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(html)))
            self.end_headers()
            self.wfile.write(html)
            done.set()

        def do_POST(self) -> None:
            self._handle()

        def do_GET(self) -> None:
            self._handle()

    server = http.server.HTTPServer(("127.0.0.1", CALLBACK_PORT), CallbackHandler)
    t = threading.Thread(target=server.serve_forever, daemon=True)
    t.start()

    print(f"LOGIN_READY: {LOGIN_URL}", flush=True)
    if open_browser:
        try:
            webbrowser.open(LOGIN_URL, new=2)
            print("BROWSER_OPENED=1", flush=True)
        except Exception as exc:
            print(f"BROWSER_OPEN_WARN={exc}", flush=True)

    sign_in_ok = done.wait(timeout=timeout_sec)
    server.shutdown()
    server.server_close()

    if not sign_in_ok:
        raise TimeoutError("等待三星帳號登入逾時（10 分鐘）")
    if error_holder:
        raise RuntimeError(error_holder[0])
    return result


def main() -> int:
    parser = argparse.ArgumentParser(description="One-click Samsung Tizen cert issuer & deployer")
    parser.add_argument("--duid", required=True, help="Samsung TV DUID")
    parser.add_argument("--tv-ip", default="192.168.0.179", help="Samsung TV IP")
    parser.add_argument("--password", default="whtv2026", help="Certificate P12 password")
    parser.add_argument("--out-dir", default="certs", help="Output directory relative to project root")
    parser.add_argument("--author-name", default="WebHomeTV", help="Author certificate CN")
    parser.add_argument("--open-browser", action="store_true", help="Open Samsung sign-in page automatically")
    parser.add_argument("--dry-run-csr", action="store_true", help="Generate & verify CSRs only without OAuth")
    parser.add_argument("--skip-deploy", action="store_true", help="Do not run deploy-tv.ps1 after issuing certs")
    args = parser.parse_args()

    out_dir = ROOT_DIR / args.out_dir
    out_dir.mkdir(parents=True, exist_ok=True)

    if args.dry_run_csr:
        a_key = generate_rsa_key()
        d_key = generate_rsa_key()
        a_csr = create_author_csr(a_key, args.author_name)
        d_csr = create_distributor_csr(d_key, "test@example.com", args.duid)
        tmp_dir = out_dir / "_dryrun"
        tmp_dir.mkdir(parents=True, exist_ok=True)
        (tmp_dir / "author.csr").write_bytes(a_csr)
        (tmp_dir / "distributor.csr").write_bytes(d_csr)
        print("DRYRUN_CSR_OK=1")
        return 0

    if not AUTHOR_CA.exists() or not DISTRIBUTOR_CA.exists():
        raise FileNotFoundError(f"Missing Samsung CA files in {CA_DIR}")

    print(f"等待三星帳號登入以簽發電視 {args.duid} 的專屬憑證…", flush=True)
    session = wait_for_samsung_login(open_browser=args.open_browser)
    email = session.get("email", "")
    print(f"SIGNIN_OK user_id={session['user_id']} email_present={bool(email)}", flush=True)

    # Generate RSA keys & CSRs
    author_key = generate_rsa_key()
    author_csr = create_author_csr(author_key, args.author_name)
    dist_key = generate_rsa_key()
    dist_csr = create_distributor_csr(dist_key, email, args.duid)

    # Request Author cert (v3)
    print("正在向三星伺服器申請 Author 憑證…", flush=True)
    author_crt = samsung_multipart_post(
        AUTHOR_URL,
        [
            ("access_token", session["access_token"]),
            ("user_id", session["user_id"]),
            ("platform", "VD"),
        ],
        "author.csr",
        author_csr,
    )

    # Request Distributor device-profile.xml (v1) & cert (v3)
    dist_fields = [
        ("access_token", session["access_token"]),
        ("user_id", session["user_id"]),
        ("privilege_level", "Public"),
        ("developer_type", "Individual"),
        ("platform", "VD"),
    ]
    print("正在向三星伺服器申請 Distributor 憑證（綁定 DUID）…", flush=True)
    device_profile = samsung_multipart_post(DISTRIBUTOR_URL_OLD, dist_fields, "distributor.csr", dist_csr)
    dist_crt = samsung_multipart_post(DISTRIBUTOR_URL, dist_fields, "distributor.csr", dist_csr)

    # Save raw PEM/XML artifacts (gitignored)
    (out_dir / "author.key").write_bytes(
        author_key.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.TraditionalOpenSSL,
            serialization.NoEncryption(),
        )
    )
    (out_dir / "author.crt").write_bytes(author_crt)
    (out_dir / "distributor.key").write_bytes(
        dist_key.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.TraditionalOpenSSL,
            serialization.NoEncryption(),
        )
    )
    (out_dir / "distributor.crt").write_bytes(dist_crt)
    (out_dir / "device-profile.xml").write_bytes(device_profile)
    (out_dir / ".cert_password").write_text(args.password, encoding="utf-8")

    # Pack legacy PKCS#12 bundles via OpenSSL 1.1.1 inside Docker
    print("正在打包 PKCS#12 憑證（author.p12 / distributor.p12）…", flush=True)
    pack_p12_with_docker(
        out_dir,
        "author.key",
        "author.crt",
        "scripts/ca/vd_tizen_dev_author_ca.cer",
        "author.p12",
        args.password,
    )
    pack_p12_with_docker(
        out_dir,
        "distributor.key",
        "distributor.crt",
        "scripts/ca/vd_tizen_dev_public2.crt",
        "distributor.p12",
        args.password,
    )
    print(f"CERT_ISSUED_OK dir={out_dir}", flush=True)

    if args.skip_deploy:
        return 0

    print(f"正在自動簽章並推送 WebHomeTV 到三星電視 ({args.tv_ip})…", flush=True)
    deploy_ps1 = ROOT_DIR / "scripts" / "deploy-tv.ps1"
    res = subprocess.run(
        [
            "powershell",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            str(deploy_ps1),
            "-TvIp",
            args.tv_ip,
            "-CertPassword",
            args.password,
        ],
        cwd=str(ROOT_DIR),
    )
    return res.returncode


if __name__ == "__main__":
    raise SystemExit(main())
