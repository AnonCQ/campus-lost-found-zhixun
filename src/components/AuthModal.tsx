/**
 * Two-Stage Campus Login & Account Switcher UI (Zero One-Click Bypass)
 *
 * Stage 1 (`account_picker`):
 *   - Choose a campus account (or tap "使用其他账号") and proceed to Stage 2 password verification.
 *   - NEVER triggers direct login; only prefills the account identifier.
 *
 * Stage 2 (`verify_login`):
 *   - Password Login (`method === 'password'`): supports account ID, bound phone, or bound email.
 *     - Bottom-left action: "验证码登录" -> navigates to Verification Code Login page.
 *     - Bottom-right action: "登录遇到问题" -> opens Help Modal ("忘记账号 / 密码" & "其他帮助").
 *   - Verification Code Login (`method === 'code'`): selectable channel ("手机验证码" | "邮箱验证码").
 *     - Bottom-left action: "密码登录" -> returns to Password Login page.
 *     - Bottom-right action: "登录遇到问题" -> opens Help Modal.
 *   - Bottom "其他方式登录" row: QQ, 微信, 谷歌 (real Firebase Google Popup), 人脸.
 */

import React, { useEffect, useMemo, useState } from 'react';
import {
  ChevronLeft,
  ChevronDown,
  ChevronRight,
  X,
  Check,
  Eye,
  EyeOff,
  Smartphone,
  Mail,
  ScanFace,
  AlertCircle,
  CheckCircle2,
  Clock,
  History,
  KeyRound,
  HelpCircle,
} from 'lucide-react';
import {
  resolveCanonicalAuthProfile,
  UserProfile,
} from '../types/models';
import { SEED_USERS } from '../data/seedData';
import { signInWithGooglePopup } from '../lib/firebase';
import { upsertUserProfile } from '../services/firestoreService';
import { resolveValidAvatarUrl } from './PublicUserProfileModal';

interface AuthModalProps {
  isOpen: boolean;
  onClose: () => void;
  currentUser: UserProfile | null;
  users?: UserProfile[];
  onSelectUser: (user: UserProfile) => void;
}

type LoginStage = 'account_picker' | 'verify_login';
type VerifyMethod = 'password' | 'code';
type CodeChannel = 'phone' | 'email';
type HelpModalView = 'menu' | 'forgot' | 'other';

const LOGIN_HISTORY_STORAGE_KEY = 'zhixun_login_history_uids_v1';

function maskPhoneNumber(phone?: string): string {
  const raw = (phone || '15033582366').trim();
  if (raw.length === 11) {
    return `${raw.slice(0, 3)}****${raw.slice(7)}`;
  }
  return raw;
}

function readLoginHistoryUids(): string[] {
  try {
    const raw = window.localStorage.getItem(LOGIN_HISTORY_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      .slice(0, 5);
  } catch {
    return [];
  }
}

function persistLoginHistoryUid(uid: string): string[] {
  const cleanUid = uid.trim();
  if (!cleanUid) return readLoginHistoryUids();
  const next = [cleanUid, ...readLoginHistoryUids().filter((id) => id !== cleanUid)].slice(0, 5);
  try {
    window.localStorage.setItem(LOGIN_HISTORY_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage quota errors
  }
  return next;
}

export const AuthModal: React.FC<AuthModalProps> = ({
  isOpen,
  onClose,
  currentUser,
  users,
  onSelectUser,
}) => {
  const [stage, setStage] = useState<LoginStage>('account_picker');
  const [method, setMethod] = useState<VerifyMethod>('password');
  const [codeChannel, setCodeChannel] = useState<CodeChannel>('phone');

  // Selected user in Stage 1 picker (identifier only — never triggers direct login)
  const [selectedUid, setSelectedUid] = useState<string>(
    currentUser?.uid || SEED_USERS[1].uid
  );
  const [isUserDropdownOpen, setIsUserDropdownOpen] = useState(false);

  // Locally remembered non-sensitive UIDs of accounts that have previously completed real login
  const [historyUids, setHistoryUids] = useState<string[]>(() => readLoginHistoryUids());

  // Terms agreement checkbox
  const [agreedTerms, setAgreedTerms] = useState<boolean>(true);
  const [termsHint, setTermsHint] = useState<boolean>(false);

  // Stage 2 form fields — password & OTP are NEVER prefilled
  const [accountInput, setAccountInput] = useState<string>(
    currentUser?.studentId || SEED_USERS[1].studentId || '2024900330'
  );
  const [passwordInput, setPasswordInput] = useState<string>('');
  const [showPassword, setShowPassword] = useState<boolean>(false);
  const [submittingPassword, setSubmittingPassword] = useState<boolean>(false);

  // Verification code form fields (Phone SMS + Bound Email)
  const [phoneInput, setPhoneInput] = useState<string>(
    currentUser?.phone || SEED_USERS[1].phone || '15033582366'
  );
  const [emailInput, setEmailInput] = useState<string>(
    currentUser?.email || SEED_USERS[1].email || 'shx20200120@gmail.com'
  );
  const [codeInput, setCodeInput] = useState<string>('');
  const [sendingCode, setSendingCode] = useState<boolean>(false);
  const [verifyingCodeLogin, setVerifyingCodeLogin] = useState<boolean>(false);
  const [phoneResendSeconds, setPhoneResendSeconds] = useState<number>(0);
  const [emailResendSeconds, setEmailResendSeconds] = useState<number>(0);
  const [codeSuccessNotice, setCodeSuccessNotice] = useState<string | null>(null);
  const [smsConfigured, setSmsConfigured] = useState<boolean | null>(null);
  const [emailSmtpConfigured, setEmailSmtpConfigured] = useState<boolean | null>(null);

  const [loadingGoogle, setLoadingGoogle] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);

  // Dedicated "登录遇到问题" popup modal state
  const [isHelpModalOpen, setIsHelpModalOpen] = useState(false);
  const [helpView, setHelpView] = useState<HelpModalView>('menu');

  const liveUsersByUid = useMemo(
    () => new Map<string, UserProfile>((users || []).map((u) => [u.uid, u])),
    [users]
  );

  const orderedUsers = useMemo(() => {
    const presetUsers = SEED_USERS.map((seedU) => {
      const liveU = liveUsersByUid.get(seedU.uid);
      return liveU ? { ...seedU, ...liveU } : seedU;
    });
    return [
      ...presetUsers.filter((u) => u.role === 'student'),
      ...presetUsers.filter((u) => u.role === 'admin'),
    ];
  }, [liveUsersByUid]);

  const historyUsers = useMemo(() => {
    return historyUids
      .map((uid) => orderedUsers.find((u) => u.uid === uid) || liveUsersByUid.get(uid))
      .filter((u): u is UserProfile => Boolean(u));
  }, [historyUids, orderedUsers, liveUsersByUid]);

  const selectedSeedUser =
    orderedUsers.find((u) => u.uid === selectedUid) || orderedUsers[0];

  useEffect(() => {
    if (isOpen) {
      setStage('account_picker');
      setMethod('password');
      setIsUserDropdownOpen(false);
      setHistoryUids(readLoginHistoryUids());
      setPasswordInput('');
      setCodeInput('');
      setAuthError(null);
      setCodeSuccessNotice(null);
      setIsHelpModalOpen(false);
      setHelpView('menu');
    }
  }, [isOpen]);

  useEffect(() => {
    if (phoneResendSeconds <= 0) return;
    const timer = window.setInterval(() => {
      setPhoneResendSeconds((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [phoneResendSeconds]);

  useEffect(() => {
    if (emailResendSeconds <= 0) return;
    const timer = window.setInterval(() => {
      setEmailResendSeconds((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [emailResendSeconds]);

  // Check real server-side delivery configuration when entering verification code mode
  useEffect(() => {
    if (!isOpen || stage !== 'verify_login' || method !== 'code') return;
    let cancelled = false;
    const endpoint = codeChannel === 'phone' ? '/api/auth/sms-status' : '/api/auth/email-status';
    fetch(endpoint)
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!cancelled && data && typeof data.configured === 'boolean') {
          if (codeChannel === 'phone') {
            setSmsConfigured(data.configured);
          } else {
            setEmailSmtpConfigured(data.configured);
          }
        }
      })
      .catch(() => {
        // Leave null if unreachable; tapping 获取验证码 still checks server directly
      });
    return () => {
      cancelled = true;
    };
  }, [isOpen, stage, method, codeChannel]);

  // Fills ONLY account identifiers (studentId / phone / email) — NEVER password, NEVER logs in
  const syncIdentifierWithUser = (u: UserProfile) => {
    setSelectedUid(u.uid);
    setAccountInput(u.studentId || u.phone || u.email || u.displayName);
    setPhoneInput(u.phone || '');
    setEmailInput(u.email || '');
    setPasswordInput('');
    setCodeInput('');
    setAuthError(null);
    setCodeSuccessNotice(null);
  };

  // Proceeds from Stage 1 account selection into Stage 2 password verification screen
  const proceedToPasswordScreenForUser = (u: UserProfile) => {
    syncIdentifierWithUser(u);
    setIsUserDropdownOpen(false);
    setMethod('password');
    setStage('verify_login');
  };

  const openHelpModal = () => {
    setHelpView('menu');
    setIsHelpModalOpen(true);
  };

  if (!isOpen) return null;

  const completeVerifiedLogin = async (
    targetUser: UserProfile,
    shouldPersistNewProfile = false
  ) => {
    setAuthError(null);
    const liveMerged = liveUsersByUid.get(targetUser.uid);
    const nextProfile: UserProfile = {
      ...(liveMerged || {}),
      ...targetUser,
      isDemoRole: targetUser.isDemoRole !== undefined ? targetUser.isDemoRole : true,
    };
    if (shouldPersistNewProfile) {
      try {
        await upsertUserProfile(nextProfile);
      } catch {
        // Ignore transient error during account switch
      }
    }
    setHistoryUids(persistLoginHistoryUid(nextProfile.uid));
    setPasswordInput('');
    setCodeInput('');
    onSelectUser(nextProfile);
    onClose();
  };

  const handleRequestVerificationCode = async () => {
    setAuthError(null);
    setCodeSuccessNotice(null);

    if (codeChannel === 'phone') {
      const trimmedPhone = phoneInput.trim();
      if (!/^1[3-9]\d{9}$/.test(trimmedPhone.replace(/[\s\-()]/g, ''))) {
        setAuthError('请输入正确的 11 位手机号');
        return;
      }
      setSendingCode(true);
      try {
        const resp = await fetch('/api/auth/sms-code', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ phone: trimmedPhone }),
        });
        const data = await resp.json().catch(() => ({}));
        if (data.code === 'SMS_NOT_CONFIGURED' || resp.status === 503) {
          setSmsConfigured(false);
          setAuthError('短信验证码服务暂未开通，请使用密码登录');
          return;
        }
        if (!resp.ok || !data.ok) {
          setAuthError(data.error || '验证码发送失败，请稍后重试');
          return;
        }
        setSmsConfigured(true);
        setCodeSuccessNotice(data.message || '验证码已发送，10 分钟内有效');
        setPhoneResendSeconds(60);
      } catch {
        setAuthError('网络连接异常，请稍后重试');
      } finally {
        setSendingCode(false);
      }
      return;
    }

    // Email channel
    const trimmedEmail = emailInput.trim();
    if (!trimmedEmail) {
      setAuthError('请输入绑定邮箱');
      return;
    }
    setSendingCode(true);
    try {
      const resp = await fetch('/api/auth/email-code', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: trimmedEmail }),
      });
      const data = await resp.json().catch(() => ({}));
      if (data.code === 'SMTP_NOT_CONFIGURED' || resp.status === 503) {
        setEmailSmtpConfigured(false);
        setAuthError('邮箱验证码服务暂未开通，请使用密码登录');
        return;
      }
      if (!resp.ok || !data.ok) {
        setAuthError(data.error || '验证码发送失败，请稍后重试');
        return;
      }
      setEmailSmtpConfigured(true);
      setCodeSuccessNotice(data.message || '验证码已发送至邮箱，10 分钟内有效');
      setEmailResendSeconds(60);
    } catch {
      setAuthError('网络连接异常，请稍后重试');
    } finally {
      setSendingCode(false);
    }
  };

  const handleVerifySubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);

    if (!agreedTerms) {
      setTermsHint(true);
      return;
    }

    if (method === 'password') {
      const trimmedAccount = accountInput.trim();
      if (!trimmedAccount) {
        setAuthError('请输入账号 ID、绑定手机号或邮箱');
        return;
      }
      if (!passwordInput.trim()) {
        setAuthError('请输入密码');
        return;
      }

      setSubmittingPassword(true);
      try {
        const resp = await fetch('/api/auth/password-login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            account: trimmedAccount,
            password: passwordInput,
          }),
        });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok || !data.ok || !data.user) {
          setAuthError(data.error || '账号或密码不正确');
          return;
        }
        await completeVerifiedLogin(data.user as UserProfile, false);
      } catch {
        setAuthError('网络连接异常，请稍后重试');
      } finally {
        setSubmittingPassword(false);
      }
      return;
    }

    if (method === 'code') {
      const trimmedCode = codeInput.trim();
      if (!/^\d{6}$/.test(trimmedCode)) {
        setAuthError('请输入 6 位验证码');
        return;
      }

      setVerifyingCodeLogin(true);
      try {
        const endpoint = codeChannel === 'phone' ? '/api/auth/sms-login' : '/api/auth/email-login';
        const payload =
          codeChannel === 'phone'
            ? { phone: phoneInput.trim(), code: trimmedCode }
            : { email: emailInput.trim(), code: trimmedCode };

        const resp = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok || !data.ok || !data.user) {
          setAuthError(data.error || '验证码不正确或已过期');
          return;
        }
        await completeVerifiedLogin(data.user as UserProfile, false);
      } catch {
        setAuthError('网络连接异常，请稍后重试');
      } finally {
        setVerifyingCodeLogin(false);
      }
    }
  };

  const handleGoogleLogin = async () => {
    setLoadingGoogle(true);
    setAuthError(null);
    setCodeSuccessNotice(null);
    try {
      const cred = await signInWithGooglePopup();
      const fbUser = cred.user;
      const profile = resolveCanonicalAuthProfile(fbUser, users || [], SEED_USERS);
      if (!liveUsersByUid.has(profile.uid)) {
        await upsertUserProfile(profile);
      }
      setHistoryUids(persistLoginHistoryUid(profile.uid));
      onSelectUser(profile);
      onClose();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setAuthError(
        msg.includes('popup-closed-by-user')
          ? '已取消谷歌登录'
          : `谷歌登录失败：${msg}`
      );
    } finally {
      setLoadingGoogle(false);
    }
  };

  // Dedicated "登录遇到问题" Modal Popup (Forgot Account/Password + Other Help)
  const renderHelpModal = () => {
    if (!isHelpModalOpen) return null;
    return (
      <div
        onClick={() => setIsHelpModalOpen(false)}
        className="fixed inset-0 z-[70] flex items-end justify-center bg-slate-950/60 backdrop-blur-[2px] p-0"
        role="dialog"
        aria-modal="true"
        aria-label="登录遇到问题"
      >
        <div
          onClick={(e) => e.stopPropagation()}
          data-testid="login-help-modal"
          className="w-full max-w-[440px] max-h-[85dvh] overflow-y-auto bg-white dark:bg-slate-900 rounded-t-[28px] shadow-2xl border-t border-x border-slate-100 dark:border-slate-800 px-5 pt-3 pb-7 space-y-4 animate-in fade-in slide-in-from-bottom-4 duration-200"
        >
          <div className="w-10 h-1 bg-slate-200 dark:bg-slate-700 rounded-full mx-auto" aria-hidden="true" />
          {/* Header */}
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-1.5">
              {helpView !== 'menu' && (
                <button
                  type="button"
                  onClick={() => setHelpView('menu')}
                  aria-label="返回问题列表"
                  className="w-7 h-7 -ml-1 rounded-full flex items-center justify-center text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                >
                  <ChevronLeft className="w-5 h-5" />
                </button>
              )}
              <h3 className="text-base font-extrabold text-slate-950 dark:text-white">
                {helpView === 'menu'
                  ? '登录遇到问题'
                  : helpView === 'forgot'
                  ? '忘记账号 / 密码'
                  : '其他帮助'}
              </h3>
            </div>
            <button
              type="button"
              onClick={() => setIsHelpModalOpen(false)}
              aria-label="关闭弹窗"
              className="w-8 h-8 rounded-full flex items-center justify-center text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          {/* Menu: 忘记账号/密码 | 其他帮助 */}
          {helpView === 'menu' && (
            <div className="space-y-2.5">
              <button
                type="button"
                data-testid="help-option-forgot"
                onClick={() => setHelpView('forgot')}
                className="w-full p-4 rounded-2xl bg-slate-50 dark:bg-slate-800/80 hover:bg-orange-50/70 dark:hover:bg-slate-800 border border-slate-200/70 dark:border-slate-700 flex items-center justify-between text-left transition-colors cursor-pointer"
              >
                <div className="flex items-center gap-3 min-w-0">
                  <div className="w-10 h-10 rounded-xl bg-orange-100 dark:bg-orange-950/70 text-[#FF5000] flex items-center justify-center shrink-0">
                    <KeyRound className="w-5 h-5" />
                  </div>
                  <div className="min-w-0">
                    <div className="text-sm font-bold text-slate-950 dark:text-white">
                      忘记账号 / 密码
                    </div>
                    <div className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                      使用验证码登录或重置校园密码
                    </div>
                  </div>
                </div>
                <ChevronRight className="w-4 h-4 text-slate-400 shrink-0" />
              </button>

              <button
                type="button"
                data-testid="help-option-other"
                onClick={() => setHelpView('other')}
                className="w-full p-4 rounded-2xl bg-slate-50 dark:bg-slate-800/80 hover:bg-blue-50/70 dark:hover:bg-slate-800 border border-slate-200/70 dark:border-slate-700 flex items-center justify-between text-left transition-colors cursor-pointer"
              >
                <div className="flex items-center gap-3 min-w-0">
                  <div className="w-10 h-10 rounded-xl bg-blue-100 dark:bg-blue-950/70 text-[#1677FF] flex items-center justify-center shrink-0">
                    <HelpCircle className="w-5 h-5" />
                  </div>
                  <div className="min-w-0">
                    <div className="text-sm font-bold text-slate-950 dark:text-white">
                      其他帮助
                    </div>
                    <div className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                      验证码收不到、换绑手机或联系服务台
                    </div>
                  </div>
                </div>
                <ChevronRight className="w-4 h-4 text-slate-400 shrink-0" />
              </button>
            </div>
          )}

          {/* Sub-view 1: 忘记账号 / 密码 */}
          {helpView === 'forgot' && (
            <div className="space-y-3 text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
              <div className="p-3.5 rounded-2xl bg-slate-50 dark:bg-slate-800/80 border border-slate-200/70 dark:border-slate-700 space-y-2">
                <div className="font-bold text-slate-900 dark:text-white">1. 改用验证码登录</div>
                <p>若忘记登录密码，可通过已绑定的手机号或邮箱获取验证码完成登录。</p>
                <button
                  type="button"
                  onClick={() => {
                    setIsHelpModalOpen(false);
                    setStage('verify_login');
                    setMethod('code');
                    setAuthError(null);
                    setCodeSuccessNotice(null);
                  }}
                  className="w-full py-2.5 rounded-xl bg-[#0B2149] hover:bg-[#081836] text-white text-xs font-bold cursor-pointer transition-colors"
                >
                  前往验证码登录
                </button>
              </div>

              <div className="p-3.5 rounded-2xl bg-slate-50 dark:bg-slate-800/80 border border-slate-200/70 dark:border-slate-700 space-y-1">
                <div className="font-bold text-slate-900 dark:text-white">2. 查询账号或重置密码</div>
                <p>支持输入学工号、绑定手机号或校园邮箱登录；如需人工重置密码，请持校园卡前往大学生活动中心一楼 105 室或校信息中心办理。</p>
              </div>
            </div>
          )}

          {/* Sub-view 2: 其他帮助 */}
          {helpView === 'other' && (
            <div className="space-y-2.5 text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
              <div className="p-3 rounded-2xl bg-slate-50 dark:bg-slate-800/80 border border-slate-200/70 dark:border-slate-700 space-y-1">
                <div className="font-bold text-slate-900 dark:text-white">收不到验证码</div>
                <p>请确认输入的手机号或邮箱与账号绑定信息一致，并检查短信拦截记录或邮箱垃圾箱。</p>
              </div>

              <div className="p-3 rounded-2xl bg-slate-50 dark:bg-slate-800/80 border border-slate-200/70 dark:border-slate-700 space-y-1">
                <div className="font-bold text-slate-900 dark:text-white">手机号或邮箱已更换</div>
                <p>登录后可在「我的 → 个人主页 → 编辑资料」中更新联系方式。</p>
              </div>

              <div className="p-3 rounded-2xl bg-slate-50 dark:bg-slate-800/80 border border-slate-200/70 dark:border-slate-700 space-y-1">
                <div className="font-bold text-slate-900 dark:text-white">联系服务台</div>
                <p>服务邮箱：service@zhixun-campus.edu.cn · 办公地点：大学生活动中心 105 室</p>
              </div>
            </div>
          )}
        </div>
      </div>
    );
  };

  // ============================================================================
  // STAGE 1: 选择校园账号（选择后进入账密登录页，不直接登录）
  // ============================================================================
  if (stage === 'account_picker') {
    return (
      <>
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-slate-950/55 backdrop-blur-[2px] p-0">
          <div className="w-full max-w-[440px] max-h-[92dvh] bg-white dark:bg-slate-900 rounded-t-[32px] shadow-2xl border-t border-x border-slate-100 dark:border-slate-800 flex flex-col overflow-hidden animate-in fade-in slide-in-from-bottom-4 duration-200">
            {/* Warm Soft-Peach Header Banner */}
            <div className="shrink-0 relative bg-gradient-to-b from-[#FFF1E6] via-[#FFF8F3] to-white dark:from-slate-800 dark:via-slate-900 dark:to-slate-900 pt-3 pb-4 px-6 overflow-hidden">
              <div className="w-10 h-1 bg-slate-300/80 dark:bg-slate-600 rounded-full mx-auto mb-3" aria-hidden="true" />
              <button
                type="button"
                onClick={onClose}
                aria-label="关闭登录弹窗"
                className="absolute top-4 right-4 w-9 h-9 rounded-full flex items-center justify-center text-slate-600 dark:text-slate-300 hover:bg-black/5 cursor-pointer z-20"
              >
                <X className="w-5 h-5 stroke-[2.2]" />
              </button>

              <div className="flex items-center justify-between gap-2">
                <div className="space-y-1 z-10">
                  <div className="text-xs font-extrabold tracking-wide text-[#FF6B2C]">
                    智寻校园
                  </div>
                  <h2 className="text-[30px] leading-[1.18] font-black text-[#22252A] dark:text-white tracking-tight">
                    让寻物
                    <br />
                    更安心
                  </h2>
                </div>

                <svg
                  viewBox="0 0 200 135"
                  className="w-44 h-28 shrink-0 -mr-2 select-none pointer-events-none"
                  aria-hidden="true"
                >
                  <circle cx="125" cy="68" r="52" fill="#FFE4D1" opacity="0.55" />
                  <rect x="136" y="76" width="38" height="28" rx="4" fill="#D5D9E0" transform="rotate(-12 136 76)" />
                  <path d="M122 54 C136 54 148 66 150 112 L106 112 C108 68 114 54 122 54 Z" fill="#FFFFFF" />
                  <circle cx="124" cy="34" r="12" fill="#FDE2D2" />
                  <path d="M113 28 C115 19 131 19 136 27 L141 29 L112 30 Z" fill="#FF6B2C" />
                  <path d="M64 78 L46 66" stroke="#FDE2D2" strokeWidth="7" strokeLinecap="round" />
                  <rect x="40" y="57" width="8" height="14" rx="2" fill="#1E293B" transform="rotate(-25 40 57)" />
                  <path d="M78 58 C92 58 100 72 104 118 L62 118 C64 76 68 58 78 58 Z" fill="#FFFFFF" />
                  <path d="M66 102 L102 102 L106 132 L62 132 Z" fill="#1E293B" />
                  <path d="M78 60 C72 75 72 95 76 112" stroke="#FF6B2C" strokeWidth="4.5" fill="none" />
                  <path d="M76 84 L112 78 L118 122 L70 122 Z" fill="#FF6B2C" />
                  <circle cx="80" cy="39" r="11.5" fill="#FDE2D2" />
                  <path d="M69 36 C70 26 86 26 90 35 C86 39 76 38 69 36 Z" fill="#1E293B" />
                  <circle cx="84" cy="42" r="2.2" fill="none" stroke="#F59E0B" strokeWidth="1.3" />
                </svg>
              </div>
            </div>

            {/* Body Content — scrollable bottom sheet body so account list never clips */}
            <div className="flex-1 overflow-y-auto px-6 pb-8 pt-2 space-y-4">
              {/* Account Selector Box */}
              <div className="space-y-2">
                <button
                  type="button"
                  onClick={() => setIsUserDropdownOpen((v) => !v)}
                  aria-expanded={isUserDropdownOpen}
                  className="w-full px-4 py-3.5 rounded-2xl bg-[#F7F8FA] dark:bg-slate-800 border border-slate-200/80 dark:border-slate-700 hover:border-slate-300 flex items-center justify-between transition-all cursor-pointer"
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <img
                      src={resolveValidAvatarUrl(selectedSeedUser.avatarUrl, selectedSeedUser.uid)}
                      alt={selectedSeedUser.displayName}
                      className="w-9 h-9 rounded-full object-cover border border-slate-200 bg-amber-50 shrink-0"
                    />
                    <div className="text-left min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="text-[17px] font-black font-mono text-slate-950 dark:text-white tracking-tight">
                          {maskPhoneNumber(selectedSeedUser.phone)}
                        </span>
                        <span className="text-xs font-extrabold text-slate-900 dark:text-white">
                          {selectedSeedUser.displayName}
                        </span>
                      </div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                        {selectedSeedUser.department} · {selectedSeedUser.className || '教职工'}
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center gap-1 text-xs font-bold text-slate-500 shrink-0 ml-2">
                    <span>{isUserDropdownOpen ? '收起' : '切换'}</span>
                    <ChevronDown
                      className={`w-4 h-4 transition-transform duration-200 ${
                        isUserDropdownOpen ? 'rotate-180 text-[#FF6B2C]' : ''
                      }`}
                    />
                  </div>
                </button>

                {/* In-flow Expandable Account List — expands sheet upward from bottom so every account is fully visible */}
                {isUserDropdownOpen && (
                  <div
                    data-testid="account-picker-list"
                    className="bg-white dark:bg-slate-800 rounded-2xl shadow-sm border border-slate-200 dark:border-slate-700 p-2 space-y-1 max-h-[45dvh] overflow-y-auto"
                  >
                    {orderedUsers.map((u) => {
                      const isSelected = u.uid === selectedSeedUser.uid;
                      return (
                        <button
                          key={u.uid}
                          type="button"
                          onClick={() => proceedToPasswordScreenForUser(u)}
                          className={`w-full min-h-[48px] px-3 py-2.5 rounded-xl flex items-center justify-between gap-2.5 text-left transition-colors cursor-pointer ${
                            isSelected
                              ? 'bg-amber-50 dark:bg-slate-700/80 text-slate-950 dark:text-white'
                              : 'hover:bg-slate-50 dark:hover:bg-slate-700/40 text-slate-700 dark:text-slate-200'
                          }`}
                        >
                          <div className="flex items-center gap-2.5 min-w-0">
                            <img
                              src={resolveValidAvatarUrl(u.avatarUrl, u.uid)}
                              alt={u.displayName}
                              className="w-8 h-8 rounded-full object-cover border border-slate-200 bg-amber-50 shrink-0"
                            />
                            <div className="min-w-0">
                              <div className="flex items-center gap-1.5">
                                <span className="text-xs font-black text-slate-900 dark:text-white">
                                  {u.displayName}
                                </span>
                                <span className="text-xs font-mono font-bold text-slate-600 dark:text-slate-300">
                                  {maskPhoneNumber(u.phone)}
                                </span>
                                {u.role === 'admin' && (
                                  <span className="text-[10px] font-bold text-[#0066CC]">
                                    · 管理员
                                  </span>
                                )}
                              </div>
                              <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                                {u.department} · {u.className || '失物招领中心'}
                              </div>
                            </div>
                          </div>
                          <div className="flex items-center gap-1 text-[#FF6B2C] shrink-0">
                            {isSelected && <Check className="w-3.5 h-3.5" />}
                            <ChevronRight className="w-4 h-4 text-slate-400" />
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Primary Button -> Opens Stage 2 Password Login (NEVER Direct Login) */}
              <button
                type="button"
                onClick={() => proceedToPasswordScreenForUser(selectedSeedUser)}
                data-testid="proceed-to-password-login-btn"
                className="w-full py-3.5 rounded-2xl bg-[#0B2149] hover:bg-[#081836] active:scale-[0.99] text-white text-[15px] font-bold tracking-wide shadow-sm transition-all cursor-pointer flex items-center justify-center gap-1.5"
              >
                <span>继续登录</span>
                <ChevronRight className="w-4 h-4" />
              </button>

              {/* Bottom Links Row */}
              <div className="flex items-center justify-between pt-1 text-xs font-medium text-slate-500 dark:text-slate-400">
                <button
                  type="button"
                  onClick={() => {
                    setAccountInput('');
                    setPasswordInput('');
                    setCodeInput('');
                    setAuthError(null);
                    setCodeSuccessNotice(null);
                    setMethod('password');
                    setStage('verify_login');
                  }}
                  className="hover:text-slate-900 dark:hover:text-white transition-colors cursor-pointer"
                >
                  使用其他账号
                </button>

                <button
                  type="button"
                  onClick={openHelpModal}
                  className="hover:text-slate-900 dark:hover:text-white transition-colors cursor-pointer"
                >
                  登录遇到问题
                </button>
              </div>
            </div>
          </div>
        </div>
        {renderHelpModal()}
      </>
    );
  }

  // ============================================================================
  // STAGE 2: 账密登录页 (`method === 'password'`) & 验证码登录页 (`method === 'code'`)
  // ============================================================================
  const isSubmitting = submittingPassword || verifyingCodeLogin;
  const activeResendSeconds = codeChannel === 'phone' ? phoneResendSeconds : emailResendSeconds;

  const isFormFilled =
    method === 'password'
      ? Boolean(accountInput.trim() && passwordInput.trim())
      : Boolean(
          (codeChannel === 'phone' ? phoneInput.trim() : emailInput.trim()) &&
            /^\d{6}$/.test(codeInput.trim())
        );

  const canSubmit = agreedTerms && isFormFilled && !isSubmitting;

  return (
    <>
      <div className="fixed inset-0 z-50 flex items-end justify-center bg-slate-950/55 backdrop-blur-[2px] p-0">
        <div className="w-full max-w-[440px] max-h-[92dvh] bg-white dark:bg-slate-900 rounded-t-[32px] shadow-2xl border-t border-x border-slate-100 dark:border-slate-800 flex flex-col relative overflow-hidden animate-in fade-in slide-in-from-bottom-4 duration-200">
          {/* Top Warm Soft-Peach Ambient Glow */}
          <div className="shrink-0 relative pt-3 pb-5 px-6 bg-gradient-to-b from-[#FFF3EA] via-[#FFF9F5] to-white dark:from-slate-800 dark:via-slate-900 dark:to-slate-900 overflow-hidden">
            <div className="w-10 h-1 bg-slate-300/80 dark:bg-slate-600 rounded-full mx-auto mb-2.5" aria-hidden="true" />
            <div
              aria-hidden="true"
              className="absolute -top-10 -right-10 w-52 h-52 rounded-full bg-[#FFE4D0]/65 blur-xl pointer-events-none"
            />
            <div
              aria-hidden="true"
              className="absolute top-6 right-16 w-28 h-28 rounded-full bg-[#FFEAD9]/70 blur-lg pointer-events-none"
            />

            {/* Top Navigation Row */}
            <div className="relative z-10 flex items-center justify-between h-10 mb-3">
              <button
                type="button"
                onClick={() => {
                  setAuthError(null);
                  setCodeSuccessNotice(null);
                  if (method === 'code') {
                    setMethod('password');
                  } else {
                    setStage('account_picker');
                  }
                }}
                aria-label={method === 'code' ? '返回密码登录' : '返回选择账号'}
                className="w-10 h-10 -ml-2 rounded-full flex items-center justify-center text-slate-900 dark:text-white hover:bg-black/5 cursor-pointer"
              >
                <ChevronLeft className="w-6 h-6 stroke-[2.2]" />
              </button>

              <button
                type="button"
                onClick={onClose}
                aria-label="关闭登录界面"
                className="w-10 h-10 -mr-2 rounded-full flex items-center justify-center text-slate-500 hover:text-slate-800 dark:text-slate-400 hover:bg-black/5 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Clean Headline (Zero instructional subtitle) */}
            <div className="relative z-10 pt-0.5">
              <h1 className="text-[26px] font-black text-slate-950 dark:text-white tracking-tight">
                {method === 'password' ? '密码登录' : '验证码登录'}
              </h1>
            </div>
          </div>

          {/* Main Form Sheet Card */}
          <div className="flex-1 overflow-y-auto bg-white dark:bg-slate-900 rounded-t-[28px] -mt-3 px-6 pt-4 pb-7 flex flex-col justify-between gap-4 z-10">
            <form onSubmit={handleVerifySubmit} className="space-y-4">
              {/* 历史登录账号 Bar — only shown once at least 1 account has logged in */}
              {historyUsers.length > 0 && (
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-slate-500 dark:text-slate-400 flex items-center gap-1">
                      <History className="w-3.5 h-3.5 text-slate-400" />
                      <span>历史登录账号</span>
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        try {
                          window.localStorage.removeItem(LOGIN_HISTORY_STORAGE_KEY);
                        } catch {
                          // ignore
                        }
                        setHistoryUids([]);
                      }}
                      className="text-[11px] text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer shrink-0 ml-2"
                    >
                      清空
                    </button>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    {historyUsers.map((u) => {
                      const active =
                        (method === 'password' &&
                          (accountInput.trim() === (u.studentId || '') ||
                            accountInput.trim() === (u.phone || '') ||
                            accountInput.trim().toLowerCase() === u.email.toLowerCase())) ||
                        (method === 'code' &&
                          ((codeChannel === 'phone' && phoneInput.trim() === (u.phone || '')) ||
                            (codeChannel === 'email' &&
                              emailInput.trim().toLowerCase() === u.email.toLowerCase())));
                      return (
                        <button
                          key={u.uid}
                          type="button"
                          onClick={() => syncIdentifierWithUser(u)}
                          className={`px-3 py-1.5 rounded-xl text-xs font-bold flex items-center gap-1.5 transition-colors cursor-pointer ${
                            active
                              ? 'bg-[#FFE14D] text-slate-950'
                              : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:bg-slate-200 dark:hover:bg-slate-700'
                          }`}
                        >
                          <img
                            src={resolveValidAvatarUrl(u.avatarUrl, u.uid)}
                            alt={u.displayName}
                            className="w-4 h-4 rounded-full object-cover shrink-0"
                          />
                          <span>{u.displayName}</span>
                          <span className="text-[11px] font-mono font-normal opacity-75">
                            {maskPhoneNumber(u.phone)}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* PAGE A: 账号密码登录 (账号支持账号 ID、绑定手机号、邮箱；无顶部验证码切换按钮) */}
              {method === 'password' && (
                <div className="bg-white dark:bg-slate-800 rounded-2xl shadow-[0_4px_24px_rgba(15,23,42,0.06)] border border-slate-100 dark:border-slate-700 divide-y divide-slate-100 dark:divide-slate-700 overflow-hidden">
                  <div className="px-4 py-3.5 flex items-center gap-3">
                    <span className="text-[15px] font-medium text-slate-700 dark:text-slate-200 w-14 shrink-0 border-r border-slate-200 dark:border-slate-700 pr-2">
                      账号
                    </span>
                    <input
                      type="text"
                      value={accountInput}
                      onChange={(e) => {
                        setAccountInput(e.target.value);
                        if (authError) setAuthError(null);
                      }}
                      placeholder="账号 ID / 手机号 / 邮箱"
                      autoComplete="username"
                      className="flex-1 text-[15px] text-slate-900 dark:text-white placeholder:text-slate-300 bg-transparent focus:outline-none min-w-0"
                    />
                    {accountInput && (
                      <button
                        type="button"
                        onClick={() => setAccountInput('')}
                        aria-label="清空账号"
                        className="text-slate-300 hover:text-slate-500 cursor-pointer shrink-0"
                      >
                        <X className="w-4 h-4" />
                      </button>
                    )}
                  </div>

                  <div className="px-4 py-3.5 flex items-center gap-3">
                    <span className="text-[15px] font-medium text-slate-700 dark:text-slate-200 w-14 shrink-0 border-r border-slate-200 dark:border-slate-700 pr-2">
                      密码
                    </span>
                    <input
                      type={showPassword ? 'text' : 'password'}
                      value={passwordInput}
                      onChange={(e) => {
                        setPasswordInput(e.target.value);
                        if (authError) setAuthError(null);
                      }}
                      placeholder="请输入密码"
                      autoComplete="current-password"
                      className="flex-1 text-[15px] text-slate-900 dark:text-white placeholder:text-slate-300 bg-transparent focus:outline-none min-w-0"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword((v) => !v)}
                      aria-label={showPassword ? '隐藏密码' : '显示密码'}
                      className="text-slate-400 hover:text-slate-600 cursor-pointer shrink-0"
                    >
                      {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                </div>
              )}

              {/* PAGE B: 验证码登录页面（支持选择「手机验证码」或「邮箱验证码」） */}
              {method === 'code' && (
                <div className="space-y-3.5">
                  <div className="grid grid-cols-2 p-1 rounded-2xl bg-slate-100 dark:bg-slate-800 border border-slate-200/70 dark:border-slate-700">
                    <button
                      type="button"
                      onClick={() => {
                        setCodeChannel('phone');
                        setCodeInput('');
                        setAuthError(null);
                        setCodeSuccessNotice(null);
                      }}
                      data-testid="otp-channel-phone-btn"
                      className={`py-2.5 rounded-xl text-xs font-bold transition-all cursor-pointer flex items-center justify-center gap-1.5 ${
                        codeChannel === 'phone'
                          ? 'bg-white dark:bg-slate-900 text-slate-950 dark:text-white shadow-xs'
                          : 'text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'
                      }`}
                    >
                      <Smartphone className="w-3.5 h-3.5" />
                      <span>手机验证码</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setCodeChannel('email');
                        setCodeInput('');
                        setAuthError(null);
                        setCodeSuccessNotice(null);
                      }}
                      data-testid="otp-channel-email-btn"
                      className={`py-2.5 rounded-xl text-xs font-bold transition-all cursor-pointer flex items-center justify-center gap-1.5 ${
                        codeChannel === 'email'
                          ? 'bg-white dark:bg-slate-900 text-slate-950 dark:text-white shadow-xs'
                          : 'text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'
                      }`}
                    >
                      <Mail className="w-3.5 h-3.5" />
                      <span>邮箱验证码</span>
                    </button>
                  </div>

                  {/* Honest channel service notice when unconfigured */}
                  {codeChannel === 'phone' && smsConfigured === false && (
                    <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/80 border border-slate-200 dark:border-slate-700 text-xs text-slate-600 dark:text-slate-300 flex items-start gap-2">
                      <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-amber-500" />
                      <span>短信验证码服务暂未开通</span>
                    </div>
                  )}

                  {codeChannel === 'email' && emailSmtpConfigured === false && (
                    <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/80 border border-slate-200 dark:border-slate-700 text-xs text-slate-600 dark:text-slate-300 flex items-start gap-2">
                      <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-amber-500" />
                      <span>邮箱验证码服务暂未开通</span>
                    </div>
                  )}

                  <div className="bg-white dark:bg-slate-800 rounded-2xl shadow-[0_4px_24px_rgba(15,23,42,0.06)] border border-slate-100 dark:border-slate-700 divide-y divide-slate-100 dark:divide-slate-700 overflow-hidden">
                    {codeChannel === 'phone' ? (
                      <div className="px-4 py-3.5 flex items-center gap-3">
                        <span className="text-[15px] font-medium text-slate-700 dark:text-slate-200 w-14 shrink-0 border-r border-slate-200 dark:border-slate-700 pr-2">
                          手机号
                        </span>
                        <input
                          type="tel"
                          inputMode="numeric"
                          maxLength={11}
                          value={phoneInput}
                          onChange={(e) => {
                            setPhoneInput(e.target.value.replace(/\D/g, '').slice(0, 11));
                            if (authError) setAuthError(null);
                            if (codeSuccessNotice) setCodeSuccessNotice(null);
                          }}
                          placeholder="请输入绑定手机号"
                          autoComplete="tel"
                          className="flex-1 text-[15px] font-mono text-slate-900 dark:text-white placeholder:text-slate-300 placeholder:font-sans bg-transparent focus:outline-none min-w-0"
                        />
                        {phoneInput && (
                          <button
                            type="button"
                            onClick={() => setPhoneInput('')}
                            aria-label="清空手机号"
                            className="text-slate-300 hover:text-slate-500 cursor-pointer shrink-0"
                          >
                            <X className="w-4 h-4" />
                          </button>
                        )}
                      </div>
                    ) : (
                      <div className="px-4 py-3.5 flex items-center gap-3">
                        <span className="text-[15px] font-medium text-slate-700 dark:text-slate-200 w-14 shrink-0 border-r border-slate-200 dark:border-slate-700 pr-2">
                          邮箱
                        </span>
                        <input
                          type="email"
                          value={emailInput}
                          onChange={(e) => {
                            setEmailInput(e.target.value);
                            if (authError) setAuthError(null);
                            if (codeSuccessNotice) setCodeSuccessNotice(null);
                          }}
                          placeholder="请输入绑定邮箱"
                          autoComplete="email"
                          className="flex-1 text-[15px] text-slate-900 dark:text-white placeholder:text-slate-300 bg-transparent focus:outline-none min-w-0"
                        />
                        {emailInput && (
                          <button
                            type="button"
                            onClick={() => setEmailInput('')}
                            aria-label="清空邮箱"
                            className="text-slate-300 hover:text-slate-500 cursor-pointer shrink-0"
                          >
                            <X className="w-4 h-4" />
                          </button>
                        )}
                      </div>
                    )}

                    <div className="px-4 py-3.5 flex items-center gap-2.5">
                      <span className="text-[15px] font-medium text-slate-700 dark:text-slate-200 w-14 shrink-0 border-r border-slate-200 dark:border-slate-700 pr-2">
                        验证码
                      </span>
                      <input
                        type="text"
                        inputMode="numeric"
                        maxLength={6}
                        value={codeInput}
                        onChange={(e) => {
                          const digits = e.target.value.replace(/\D/g, '').slice(0, 6);
                          setCodeInput(digits);
                          if (authError) setAuthError(null);
                        }}
                        placeholder="6 位验证码"
                        autoComplete="one-time-code"
                        className="flex-1 text-[15px] font-mono tracking-widest text-slate-900 dark:text-white placeholder:text-slate-300 placeholder:tracking-normal placeholder:font-sans bg-transparent focus:outline-none min-w-0"
                      />
                      <button
                        type="button"
                        disabled={sendingCode || activeResendSeconds > 0}
                        onClick={handleRequestVerificationCode}
                        className="px-3 py-1.5 rounded-lg text-xs font-bold shrink-0 transition-colors cursor-pointer bg-[#FFF3EA] text-[#FF6B2C] hover:bg-[#FFE4D1] disabled:bg-slate-100 disabled:text-slate-400 disabled:cursor-not-allowed dark:bg-slate-700 dark:text-amber-300"
                      >
                        {sendingCode
                          ? '发送中...'
                          : activeResendSeconds > 0
                          ? `${activeResendSeconds}s`
                          : '获取验证码'}
                      </button>
                    </div>
                  </div>
                </div>
              )}

              {/* Terms Agreement Checkbox Row */}
              <label className="flex items-center gap-2 cursor-pointer select-none pt-0.5">
                <input
                  type="checkbox"
                  checked={agreedTerms}
                  onChange={(e) => {
                    setAgreedTerms(e.target.checked);
                    if (e.target.checked) setTermsHint(false);
                  }}
                  className="w-4 h-4 rounded border-slate-300 text-[#FF6B2C] focus:ring-0 cursor-pointer"
                />
                <span className="text-xs text-slate-500 dark:text-slate-400">
                  已阅读并同意
                  <span className="text-[#FF6B2C]">《用户协议》</span>与
                  <span className="text-[#FF6B2C]">《隐私政策》</span>
                </span>
              </label>

              {termsHint && (
                <div className="text-xs text-[#FF5000] font-semibold">
                  请先勾选同意《用户协议》与《隐私政策》
                </div>
              )}

              {codeSuccessNotice && method === 'code' && (
                <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-xs text-emerald-800 flex items-start gap-2">
                  <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5 text-emerald-600" />
                  <span>{codeSuccessNotice}</span>
                </div>
              )}

              {authError && (
                <div className="p-3 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 text-xs text-amber-800 dark:text-amber-200 flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
                  <span>{authError}</span>
                </div>
              )}

              {/* Submit Button */}
              <button
                type="submit"
                disabled={isSubmitting}
                className={`w-full py-3.5 rounded-xl text-[16px] font-bold transition-all flex items-center justify-center gap-2 ${
                  canSubmit
                    ? 'bg-[#0B2149] hover:bg-[#081836] text-white shadow-sm cursor-pointer'
                    : 'bg-[#CCCCCC] dark:bg-slate-700 text-white cursor-pointer'
                }`}
              >
                {isSubmitting ? (
                  <>
                    <Clock className="w-4 h-4 animate-spin" />
                    <span>登录中...</span>
                  </>
                ) : (
                  <span>登录</span>
                )}
              </button>

              {/* Bottom Action Links: Left = 验证码登录 (or 密码登录 on code page), Right = 登录遇到问题 */}
              <div className="flex items-center justify-between text-xs font-medium text-slate-600 dark:text-slate-400 pt-1">
                {method === 'password' ? (
                  <button
                    type="button"
                    data-testid="switch-to-code-login-btn"
                    onClick={() => {
                      setMethod('code');
                      setAuthError(null);
                      setCodeSuccessNotice(null);
                    }}
                    className="hover:text-slate-950 dark:hover:text-white cursor-pointer transition-colors"
                  >
                    验证码登录
                  </button>
                ) : (
                  <button
                    type="button"
                    data-testid="switch-to-password-login-btn"
                    onClick={() => {
                      setMethod('password');
                      setAuthError(null);
                      setCodeSuccessNotice(null);
                    }}
                    className="hover:text-slate-950 dark:hover:text-white cursor-pointer transition-colors"
                  >
                    密码登录
                  </button>
                )}

                <button
                  type="button"
                  data-testid="login-help-trigger-btn"
                  onClick={openHelpModal}
                  className="hover:text-slate-950 dark:hover:text-white cursor-pointer transition-colors"
                >
                  登录遇到问题
                </button>
              </div>
            </form>

            {/* Bottom Circular Icons Row: 其他方式登录 (QQ、微信、谷歌、人脸) */}
            <div className="pt-8 pb-2 space-y-4">
              <div className="flex items-center gap-3 px-4">
                <div className="h-px flex-1 bg-slate-100 dark:bg-slate-800" />
                <span className="text-[11px] text-slate-400">其他方式登录</span>
                <div className="h-px flex-1 bg-slate-100 dark:bg-slate-800" />
              </div>

              <div className="grid grid-cols-4 gap-2 px-1">
                {/* 1. QQ */}
                <button
                  type="button"
                  onClick={() => {
                    setCodeSuccessNotice(null);
                    setAuthError('QQ 登录暂未开通，请使用密码或验证码登录');
                  }}
                  aria-label="QQ 登录"
                  className="flex flex-col items-center gap-1.5 cursor-pointer group"
                >
                  <div className="w-11 h-11 rounded-full bg-[#12B7F5] text-white flex items-center justify-center shadow-xs transition-transform group-hover:scale-105">
                    <svg viewBox="0 0 24 24" className="w-5 h-5 fill-current" aria-hidden="true">
                      <path d="M12 2.4c-3.5 0-6.1 2.7-6.1 6.5 0 .7.1 1.4.2 2-.9 1.1-1.7 2.8-1.8 4.2-.1.8.2 1.2.6 1.2.4 0 .9-.5 1.4-1.2.3.9.8 1.7 1.4 2.3-.7.4-1.3.9-1.3 1.4 0 .6.9 1.1 2.4 1.1 1.2 0 2.3-.4 3.2-1 .9.6 2 1 3.2 1 1.5 0 2.4-.5 2.4-1.1 0-.5-.6-1-1.3-1.4.6-.6 1.1-1.4 1.4-2.3.5.7 1 1.2 1.4 1.2.4 0 .7-.4.6-1.2-.1-1.4-.9-3.1-1.8-4.2.1-.6.2-1.3.2-2 0-3.8-2.6-6.5-6.1-6.5z" />
                    </svg>
                  </div>
                  <span className="text-[11px] font-medium text-slate-600 dark:text-slate-300">
                    QQ
                  </span>
                </button>

                {/* 2. 微信 */}
                <button
                  type="button"
                  onClick={() => {
                    setCodeSuccessNotice(null);
                    setAuthError('微信登录暂未开通，请使用密码或验证码登录');
                  }}
                  aria-label="微信登录"
                  className="flex flex-col items-center gap-1.5 cursor-pointer group"
                >
                  <div className="w-11 h-11 rounded-full bg-[#07C160] text-white flex items-center justify-center shadow-xs transition-transform group-hover:scale-105">
                    <svg viewBox="0 0 24 24" className="w-5 h-5 fill-current" aria-hidden="true">
                      <path d="M9.5 4.5C5.9 4.5 3 6.9 3 9.9c0 1.7.9 3.2 2.4 4.2l-.6 1.9 2.1-1.1c.8.2 1.7.4 2.6.4.3 0 .6 0 .9-.1-.2-.5-.3-1.1-.3-1.7 0-2.7 2.6-4.8 5.8-4.8.3 0 .6 0 .9.1C16.2 6.3 13.2 4.5 9.5 4.5zm-2 4.3a.9.9 0 110-1.8.9.9 0 010 1.8zm4 0a.9.9 0 110-1.8.9.9 0 010 1.8zm4.4 1.4c-2.8 0-5.1 1.8-5.1 4.1s2.3 4.1 5.1 4.1c.7 0 1.3-.1 1.9-.3l1.7.9-.5-1.5c1.2-.8 2-2 2-3.2 0-2.3-2.3-4.1-5.1-4.1zm-1.6 3.4a.75.75 0 110-1.5.75.75 0 010 1.5zm3.3 0a.75.75 0 110-1.5.75.75 0 010 1.5z" />
                    </svg>
                  </div>
                  <span className="text-[11px] font-medium text-slate-600 dark:text-slate-300">
                    微信
                  </span>
                </button>

                {/* 3. 谷歌 (Real Firebase Google Popup Auth) */}
                <button
                  type="button"
                  disabled={loadingGoogle}
                  onClick={handleGoogleLogin}
                  aria-label="谷歌登录"
                  className="flex flex-col items-center gap-1.5 cursor-pointer group disabled:opacity-50"
                >
                  <div className="w-11 h-11 rounded-full bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 flex items-center justify-center shadow-xs transition-transform group-hover:scale-105">
                    <svg viewBox="0 0 24 24" className="w-5 h-5" aria-hidden="true">
                      <path
                        fill="#4285F4"
                        d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"
                      />
                      <path
                        fill="#34A853"
                        d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
                      />
                      <path
                        fill="#FBBC05"
                        d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z"
                      />
                      <path
                        fill="#EA4335"
                        d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z"
                      />
                    </svg>
                  </div>
                  <span className="text-[11px] font-medium text-slate-600 dark:text-slate-300">
                    谷歌
                  </span>
                </button>

                {/* 4. 人脸 */}
                <button
                  type="button"
                  onClick={() => {
                    setCodeSuccessNotice(null);
                    setAuthError('人脸登录暂未开通，请使用密码或验证码登录');
                  }}
                  aria-label="人脸登录"
                  className="flex flex-col items-center gap-1.5 cursor-pointer group"
                >
                  <div className="w-11 h-11 rounded-full bg-slate-900 dark:bg-slate-700 text-white flex items-center justify-center shadow-xs transition-transform group-hover:scale-105">
                    <ScanFace className="w-5 h-5" />
                  </div>
                  <span className="text-[11px] font-medium text-slate-600 dark:text-slate-300">
                    人脸
                  </span>
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
      {renderHelpModal()}
    </>
  );
};
