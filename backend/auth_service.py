"""
Server-Side Authentication Service (Python FastAPI Port)
- Salted scrypt password verification for the 4 preset campus accounts (admin + 3 team students)
- Constant-time comparison + 5 consecutive failures -> 60s lockout
- Real 6-digit email OTP lifecycle via smtplib when SMTP_USER / SMTP_PASS are configured
- Real 6-digit SMS OTP lifecycle via external HTTPS SMS gateway when SMS_PROVIDER_URL / SMS_API_KEY are configured
"""

import hashlib
import hmac
import re
import secrets
import smtplib
import time
from email.mime.multipart import MIMEMultipart
from email.mime.text import MIMEText
from typing import Any, Dict, List, Optional
from urllib.parse import urlparse

import httpx

from backend.config import (
    SMS_API_KEY,
    SMS_PROVIDER_URL,
    SMTP_HOST,
    SMTP_PASS,
    SMTP_PORT,
    SMTP_USER,
)

SCRYPT_N = 16384
SCRYPT_R = 8
SCRYPT_P = 1
PASSWORD_KEY_LEN = 64
OTP_KEY_LEN = 32

MAX_CONSECUTIVE_PASSWORD_FAILURES = 5
PASSWORD_LOCKOUT_SECONDS = 60

EMAIL_CODE_TTL_SECONDS = 10 * 60
EMAIL_CODE_MAX_ATTEMPTS = 5

# Exact per-account salted scrypt hashes matching origin/main preset credentials (4 accounts)
PRESET_PASSWORD_CREDENTIALS: Dict[str, Dict[str, str]] = {
    "admin_shx614519": {
        "saltHex": "144b78805ac90693608527679a273fd0",
        "hashHex": "ffcd4fd455d6c8a76fcfb67457e82b715b2a686e277fb6991b2cfa567a7a84083fee6a257b67526dddb27362781bedf64419033cb8b3a9c512c78b0daf012fcf",
    },
    "student_he": {
        "saltHex": "f33473e1c77ea624018ddaa57cebee08",
        "hashHex": "1d61b7084a29f26e5416af4ede5db022167cbe57f0c7ae459d6b678b2ef5272ca90f6e29b018f22a833ecbc889d0b9df4caded514776ea645468dbc1616874cc",
    },
    "student_yang": {
        "saltHex": "bd8f4cc794b10bb376a0bdd30b8b8c35",
        "hashHex": "208bc0ae78aef6cd4b29927b6c2a20d04de0ea6d5b60073775224baebf6759d2a477f9b940abad897474c1f8fc4fadc6cb8eac78ed735566c6746895f3740060",
    },
    "student_liu": {
        "saltHex": "e2d478953e7569cb77032c6e02ed0892",
        "hashHex": "49c4b748e4d22744fdcc409e7114e844e0f8d2d5d73f28afcbbdd2c6a94adc0ac0bc3a9e4a08d2e97732f79f9edc694ede4cb2f15dee14e92d25cd0711e3db90",
    },
}

_DUMMY_SALT = bytes.fromhex("00112233445566778899aabbccddeeff")
_password_lockouts: Dict[str, Dict[str, float]] = {}
_active_email_codes: Dict[str, Dict[str, Any]] = {}
_active_sms_codes: Dict[str, Dict[str, Any]] = {}


def _normalize(raw: str) -> str:
    return (raw or "").strip().lower()


def normalize_phone(raw: str) -> str:
    return re.sub(r"[\s\-()]", "", str(raw or "")).strip()


def _derive_scrypt_hex(secret: str, salt_hex: str, key_len: int) -> str:
    dk = hashlib.scrypt(
        secret.encode("utf-8"),
        salt=bytes.fromhex(salt_hex),
        n=SCRYPT_N,
        r=SCRYPT_R,
        p=SCRYPT_P,
        dklen=key_len,
    )
    return dk.hex()


def get_smtp_status() -> Dict[str, Any]:
    configured = bool(SMTP_USER and SMTP_PASS)
    return {
        "host": SMTP_HOST,
        "port": SMTP_PORT,
        "configured": configured,
    }


def _is_safe_external_https_url(raw_url: str) -> bool:
    try:
        parsed = urlparse(raw_url)
        if parsed.scheme != "https":
            return False
        host = (parsed.hostname or "").lower()
        if (
            not host
            or host in ("localhost", "127.0.0.1", "::1", "0.0.0.0")
            or host.startswith("10.")
            or host.startswith("192.168.")
            or host.startswith("169.254.")
            or re.match(r"^172\.(1[6-9]|2\d|3[01])\.", host)
            or host.endswith(".internal")
            or host.endswith(".local")
        ):
            return False
        return True
    except Exception:
        return False


def get_sms_status() -> Dict[str, Any]:
    configured = bool(SMS_PROVIDER_URL and SMS_API_KEY and _is_safe_external_https_url(SMS_PROVIDER_URL))
    return {
        "providerUrl": SMS_PROVIDER_URL,
        "configured": configured,
    }


def find_user_by_identifier(users: List[Dict[str, Any]], account: str) -> Optional[Dict[str, Any]]:
    norm = _normalize(account)
    if not norm:
        return None
    norm_digits = re.sub(r"^\+?86", "", normalize_phone(norm))
    for u in users:
        candidates = [
            u.get("studentId"),
            u.get("displayName"),
            u.get("email"),
            u.get("phone"),
            u.get("uid"),
        ]
        if any(_normalize(str(c)) == norm for c in candidates if c):
            return u
        if norm_digits and u.get("phone"):
            user_digits = re.sub(r"^\+?86", "", normalize_phone(str(u["phone"])))
            if user_digits == norm_digits:
                return u
    return None


def find_user_by_phone(users: List[Dict[str, Any]], phone: str) -> Optional[Dict[str, Any]]:
    norm = normalize_phone(phone)
    if not norm:
        return None
    for u in users:
        if normalize_phone(str(u.get("phone") or "")) == norm:
            return u
    return None


def find_user_by_email(users: List[Dict[str, Any]], email: str) -> Optional[Dict[str, Any]]:
    norm = _normalize(email)
    if not norm:
        return None
    for u in users:
        if _normalize(str(u.get("email") or "")) == norm:
            return u
    return None


def verify_password_login(
    users: List[Dict[str, Any]],
    account: str,
    password: str,
) -> Dict[str, Any]:
    now = time.time()
    trimmed_acc = (account or "").strip()
    raw_pwd = password if isinstance(password, str) else ""

    if not trimmed_acc:
        return {"ok": False, "status": 400, "code": "EMPTY_ACCOUNT", "error": "请输入学工号、姓名或校园邮箱"}
    if not raw_pwd.strip():
        return {"ok": False, "status": 400, "code": "EMPTY_PASSWORD", "error": "请输入登录密码"}

    matched_user = find_user_by_identifier(users, trimmed_acc)
    lock_key = matched_user["uid"] if matched_user else f"unknown:{_normalize(trimmed_acc)}"

    lock_state = _password_lockouts.get(lock_key)
    if lock_state and lock_state.get("locked_until", 0) > now:
        rem = max(1, int(lock_state["locked_until"] - now + 0.999))
        return {
            "ok": False,
            "status": 429,
            "code": "ACCOUNT_LOCKED",
            "lockedSecondsRemaining": rem,
            "error": f"该账号连续输错密码次数过多，请 {rem} 秒后再试",
        }
    if lock_state and 0 < lock_state.get("locked_until", 0) <= now:
        _password_lockouts.pop(lock_key, None)

    cred = PRESET_PASSWORD_CREDENTIALS.get(matched_user["uid"]) if matched_user else None
    pwd_ok = False
    if cred:
        derived = _derive_scrypt_hex(raw_pwd, cred["saltHex"], PASSWORD_KEY_LEN)
        pwd_ok = hmac.compare_digest(bytes.fromhex(derived), bytes.fromhex(cred["hashHex"]))
    else:
        hashlib.scrypt(
            raw_pwd.encode("utf-8"),
            salt=_DUMMY_SALT,
            n=SCRYPT_N,
            r=SCRYPT_R,
            p=SCRYPT_P,
            dklen=PASSWORD_KEY_LEN,
        )

    if not matched_user or not pwd_ok:
        prev = int(_password_lockouts.get(lock_key, {}).get("failures", 0))
        nxt = prev + 1
        if nxt >= MAX_CONSECUTIVE_PASSWORD_FAILURES:
            _password_lockouts[lock_key] = {
                "failures": nxt,
                "locked_until": now + PASSWORD_LOCKOUT_SECONDS,
            }
            return {
                "ok": False,
                "status": 429,
                "code": "ACCOUNT_LOCKED",
                "lockedSecondsRemaining": PASSWORD_LOCKOUT_SECONDS,
                "error": "连续输错密码 5 次，该账号已锁定 60 秒，请稍后再试",
            }
        _password_lockouts[lock_key] = {"failures": nxt, "locked_until": 0}
        return {
            "ok": False,
            "status": 401,
            "code": "INVALID_CREDENTIALS",
            "failuresRemaining": MAX_CONSECUTIVE_PASSWORD_FAILURES - nxt,
            "error": "账号或密码不正确",
        }

    _password_lockouts.pop(lock_key, None)
    return {"ok": True, "status": 200, "user": matched_user}


def send_email_verification_code(users: List[Dict[str, Any]], email_input: str) -> Dict[str, Any]:
    norm_email = _normalize(email_input)
    if not norm_email or not re.match(r"^[^\s@]+@[^\s@]+\.[^\s@]+$", norm_email):
        return {"ok": False, "status": 400, "code": "INVALID_EMAIL", "error": "请输入有效的校园邮箱地址"}

    matched_user = find_user_by_email(users, norm_email)
    if not matched_user:
        return {"ok": False, "status": 404, "code": "EMAIL_NOT_BOUND", "error": "该邮箱未绑定账号"}

    smtp = get_smtp_status()
    if not smtp["configured"]:
        return {
            "ok": False,
            "status": 422,
            "code": "SMTP_NOT_CONFIGURED",
            "error": "邮箱验证码暂未开通（邮件服务未配置）",
        }

    code = str(secrets.randbelow(900000) + 100000)
    salt_hex = secrets.token_hex(16)
    hash_hex = _derive_scrypt_hex(code, salt_hex, OTP_KEY_LEN)
    now = time.time()
    _active_email_codes[norm_email] = {
        "uid": matched_user["uid"],
        "email": norm_email,
        "codeSaltHex": salt_hex,
        "codeHashHex": hash_hex,
        "expiresAt": now + EMAIL_CODE_TTL_SECONDS,
        "attemptsRemaining": EMAIL_CODE_MAX_ATTEMPTS,
    }

    try:
        msg = MIMEMultipart("alternative")
        msg["Subject"] = "【智寻校园】登录邮箱验证码"
        msg["From"] = f"智寻校园 <{SMTP_USER}>"
        msg["To"] = matched_user["email"]
        body = (
            f"您好，{matched_user['displayName']}：\n\n"
            f"您正在使用邮箱验证码登录「智寻校园」，本次验证码为：{code}\n"
            f"验证码 10 分钟内有效，最多可验证 5 次。"
        )
        msg.attach(MIMEText(body, "plain", "utf-8"))
        if SMTP_PORT == 465:
            with smtplib.SMTP_SSL(SMTP_HOST, SMTP_PORT, timeout=15) as server:
                server.login(SMTP_USER, SMTP_PASS)
                server.sendmail(SMTP_USER, [matched_user["email"]], msg.as_string())
        else:
            with smtplib.SMTP(SMTP_HOST, SMTP_PORT, timeout=15) as server:
                server.starttls()
                server.login(SMTP_USER, SMTP_PASS)
                server.sendmail(SMTP_USER, [matched_user["email"]], msg.as_string())

        return {
            "ok": True,
            "status": 200,
            "message": "验证码已发送至绑定邮箱，10 分钟内有效",
            "expiresInSeconds": EMAIL_CODE_TTL_SECONDS,
        }
    except Exception as exc:
        _active_email_codes.pop(norm_email, None)
        print(f"[Auth SMTP Error] {exc}")
        return {
            "ok": False,
            "status": 502,
            "code": "SMTP_SEND_FAILED",
            "error": "邮件发送失败，请稍后重试或联系管理员检查 SMTP 配置",
        }


def verify_email_code_login(
    users: List[Dict[str, Any]], email_input: str, code_input: str
) -> Dict[str, Any]:
    norm_email = _normalize(email_input)
    trimmed_code = (code_input or "").strip()
    if not norm_email or not re.match(r"^[^\s@]+@[^\s@]+\.[^\s@]+$", norm_email):
        return {"ok": False, "status": 400, "code": "INVALID_EMAIL", "error": "请输入有效的校园邮箱地址"}
    matched_user = find_user_by_email(users, norm_email)
    if not matched_user:
        return {"ok": False, "status": 404, "code": "EMAIL_NOT_BOUND", "error": "该邮箱未绑定账号"}
    if not re.fullmatch(r"\d{6}", trimmed_code):
        return {"ok": False, "status": 400, "code": "INVALID_CODE_FORMAT", "error": "请输入 6 位数字验证码"}

    rec = _active_email_codes.get(norm_email)
    if not rec:
        return {"ok": False, "status": 400, "code": "CODE_NOT_FOUND", "error": "验证码不存在或已失效，请先获取验证码"}
    if time.time() > rec["expiresAt"]:
        _active_email_codes.pop(norm_email, None)
        return {"ok": False, "status": 400, "code": "CODE_EXPIRED", "error": "验证码已过期，请重新获取"}
    if rec["attemptsRemaining"] <= 0:
        _active_email_codes.pop(norm_email, None)
        return {
            "ok": False,
            "status": 429,
            "code": "ATTEMPTS_EXHAUSTED",
            "attemptsRemaining": 0,
            "error": "验证码错误次数已达上限，请重新获取",
        }

    derived = _derive_scrypt_hex(trimmed_code, rec["codeSaltHex"], OTP_KEY_LEN)
    if not hmac.compare_digest(bytes.fromhex(derived), bytes.fromhex(rec["codeHashHex"])):
        rec["attemptsRemaining"] -= 1
        if rec["attemptsRemaining"] <= 0:
            _active_email_codes.pop(norm_email, None)
            return {
                "ok": False,
                "status": 429,
                "code": "ATTEMPTS_EXHAUSTED",
                "attemptsRemaining": 0,
                "error": "验证码错误次数已达上限，请重新获取",
            }
        return {
            "ok": False,
            "status": 401,
            "code": "INVALID_CODE",
            "attemptsRemaining": rec["attemptsRemaining"],
            "error": f"验证码不正确，还可尝试 {rec['attemptsRemaining']} 次",
        }

    _active_email_codes.pop(norm_email, None)
    return {"ok": True, "status": 200, "user": matched_user}


# =========================================================================
# SMS Verification Code (Phone OTP) Lifecycle
# =========================================================================

def send_sms_verification_code(users: List[Dict[str, Any]], phone_input: str) -> Dict[str, Any]:
    norm_phone = normalize_phone(phone_input)
    if not re.fullmatch(r"1[3-9]\d{9}", norm_phone):
        return {
            "ok": False,
            "status": 400,
            "code": "INVALID_PHONE",
            "error": "请输入有效的 11 位中国大陆手机号",
        }

    matched_user = find_user_by_phone(users, norm_phone)
    if not matched_user:
        return {
            "ok": False,
            "status": 404,
            "code": "PHONE_NOT_BOUND",
            "error": "该手机号未绑定校园账号",
        }

    sms = get_sms_status()
    if not sms["configured"]:
        return {
            "ok": False,
            "status": 422,
            "code": "SMS_NOT_CONFIGURED",
            "error": "手机短信验证码暂未开通（短信服务未配置）",
        }

    code = str(secrets.randbelow(900000) + 100000)
    salt_hex = secrets.token_hex(16)
    hash_hex = _derive_scrypt_hex(code, salt_hex, OTP_KEY_LEN)
    now = time.time()
    _active_sms_codes[norm_phone] = {
        "uid": matched_user["uid"],
        "phone": norm_phone,
        "codeSaltHex": salt_hex,
        "codeHashHex": hash_hex,
        "expiresAt": now + EMAIL_CODE_TTL_SECONDS,
        "attemptsRemaining": EMAIL_CODE_MAX_ATTEMPTS,
    }

    try:
        resp = httpx.post(
            SMS_PROVIDER_URL,
            headers={
                "Content-Type": "application/json",
                "Authorization": f"Bearer {SMS_API_KEY}",
            },
            json={
                "phone": norm_phone,
                "code": code,
                "template": "campus_login_otp",
                "ttlMinutes": 10,
            },
            timeout=15.0,
        )
        if resp.status_code >= 400:
            raise RuntimeError(f"SMS provider returned HTTP {resp.status_code}")
        return {
            "ok": True,
            "status": 200,
            "message": "验证码已发送至绑定手机号，10 分钟内有效",
            "expiresInSeconds": EMAIL_CODE_TTL_SECONDS,
        }
    except Exception as exc:
        _active_sms_codes.pop(norm_phone, None)
        print(f"[Auth SMS Error] {exc}")
        return {
            "ok": False,
            "status": 502,
            "code": "SMS_SEND_FAILED",
            "error": "短信发送失败，请稍后重试或改用密码登录",
        }


def verify_sms_code_login(
    users: List[Dict[str, Any]], phone_input: str, code_input: str
) -> Dict[str, Any]:
    norm_phone = normalize_phone(phone_input)
    trimmed_code = (code_input or "").strip()
    if not re.fullmatch(r"1[3-9]\d{9}", norm_phone):
        return {
            "ok": False,
            "status": 400,
            "code": "INVALID_PHONE",
            "error": "请输入有效的 11 位中国大陆手机号",
        }
    matched_user = find_user_by_phone(users, norm_phone)
    if not matched_user:
        return {
            "ok": False,
            "status": 404,
            "code": "PHONE_NOT_BOUND",
            "error": "该手机号未绑定校园账号",
        }
    if not re.fullmatch(r"\d{6}", trimmed_code):
        return {
            "ok": False,
            "status": 400,
            "code": "INVALID_CODE_FORMAT",
            "error": "请输入 6 位数字验证码",
        }

    rec = _active_sms_codes.get(norm_phone)
    if not rec:
        return {
            "ok": False,
            "status": 400,
            "code": "CODE_NOT_FOUND",
            "error": "验证码不存在或已失效，请先获取验证码",
        }
    if time.time() > rec["expiresAt"]:
        _active_sms_codes.pop(norm_phone, None)
        return {
            "ok": False,
            "status": 400,
            "code": "CODE_EXPIRED",
            "error": "验证码已过期，请重新获取",
        }
    if rec["attemptsRemaining"] <= 0:
        _active_sms_codes.pop(norm_phone, None)
        return {
            "ok": False,
            "status": 429,
            "code": "ATTEMPTS_EXHAUSTED",
            "attemptsRemaining": 0,
            "error": "验证码错误次数已达上限，请重新获取",
        }

    derived = _derive_scrypt_hex(trimmed_code, rec["codeSaltHex"], OTP_KEY_LEN)
    if not hmac.compare_digest(bytes.fromhex(derived), bytes.fromhex(rec["codeHashHex"])):
        rec["attemptsRemaining"] -= 1
        if rec["attemptsRemaining"] <= 0:
            _active_sms_codes.pop(norm_phone, None)
            return {
                "ok": False,
                "status": 429,
                "code": "ATTEMPTS_EXHAUSTED",
                "attemptsRemaining": 0,
                "error": "验证码错误次数已达上限，请重新获取",
            }
        return {
            "ok": False,
            "status": 401,
            "code": "INVALID_CODE",
            "attemptsRemaining": rec["attemptsRemaining"],
            "error": f"验证码不正确，还可尝试 {rec['attemptsRemaining']} 次",
        }

    _active_sms_codes.pop(norm_phone, None)
    return {"ok": True, "status": 200, "user": matched_user}
