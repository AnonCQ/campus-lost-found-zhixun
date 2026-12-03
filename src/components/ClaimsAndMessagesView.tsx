/**
 * 认领进度与交接凭证页 (Peer-First Self-Handover + Optional Service Center Pickup)
 *
 * - Default peer-to-peer workflow ('self_handover'):
 *   - Matched students contact each other via in-app chat and agree on face-to-face handover directly.
 *   - The counterparty student (post owner) confirms verification details directly without requiring admin review.
 * - Optional service center workflow ('service_center'):
 *   - If students cannot meet directly, either party can choose or switch to depositing the item at
 *     行政楼 105 室失物招领服务中心 (苏老师) for 6-digit code pickup.
 * - Strict One-Way Voucher Protocol:
 *   - loserUid (失主): exclusively views the 6-digit handoverCode + QR voucher after confirmation.
 *   - finderUid (拾主/实物持有人) or admin (值班老师): exclusively sees the 6-digit verification input box.
 */

import React, { useMemo, useState } from 'react';
import {
  ShieldCheck,
  CheckCircle2,
  XCircle,
  KeyRound,
  QrCode,
  AlertCircle,
  Clock,
  MapPin,
  Plus,
  ChevronDown,
  RefreshCw,
  Star,
  MessageCircle,
  Users,
  Building2,
  ArrowLeftRight,
} from 'lucide-react';
import {
  ClaimRecord,
  HandoverMode,
  LostFoundItem,
  MessageRecord,
  resolveClaimRoleActors,
  UserProfile,
} from '../types/models';
import {
  confirmOrRejectClaim,
  createClaimRequest,
  submitHandoverMutualReview,
  updateClaimHandoverMode,
  verifyHandoverCodeAndComplete,
} from '../services/firestoreService';
import { QrCodeSvg, ResilientItemImage } from './QrCodeSvg';

interface ClaimsAndMessagesViewProps {
  items: LostFoundItem[];
  claims: ClaimRecord[];
  messages: MessageRecord[];
  currentUser: UserProfile;
  initialItemId?: string | null;
  onOpenChat?: (itemId: string, partnerUid: string) => void;
  onDataMutated: () => Promise<void>;
}

type ClaimFilterTab = 'all' | 'pending_review' | 'approved_handover' | 'completed';

export const ClaimsAndMessagesView: React.FC<ClaimsAndMessagesViewProps> = ({
  items,
  claims,
  currentUser,
  initialItemId,
  onOpenChat,
  onDataMutated,
}) => {
  const isAdmin = currentUser.role === 'admin';

  // Exclude the current user's own posts and non-claimable posts from the + 认领/归还 dropdown
  const claimableItems = useMemo(
    () =>
      items.filter(
        (it) =>
          it.ownerUid !== currentUser.uid &&
          it.status !== 'delisted' &&
          it.status !== 'returned' &&
          it.status !== 'handover'
      ),
    [items, currentUser.uid]
  );

  const [statusFilter, setStatusFilter] = useState<ClaimFilterTab>('all');
  const [showNewClaimSheet, setShowNewClaimSheet] = useState(false);
  const [selectedItemId, setSelectedItemId] = useState<string>(
    initialItemId && claimableItems.some((i) => i.id === initialItemId)
      ? initialItemId
      : claimableItems[0]?.id || ''
  );
  const [newClaimAnswer, setNewClaimAnswer] = useState('');
  const [newClaimMode, setNewClaimMode] = useState<HandoverMode>('self_handover');
  const [newClaimMeetingNote, setNewClaimMeetingNote] = useState('');
  const [submittingNewClaim, setSubmittingNewClaim] = useState(false);
  const [claimErrorMsg, setClaimErrorMsg] = useState<string | null>(null);

  // Per-claim confirmation mode selector + loading state
  const [decisionModeByClaimId, setDecisionModeByClaimId] = useState<Record<string, HandoverMode>>({});
  const [reviewingClaimId, setReviewingClaimId] = useState<string | null>(null);
  const [switchingModeClaimId, setSwitchingModeClaimId] = useState<string | null>(null);

  // Handover verification code input per claimId
  const [handoverCodeInputs, setHandoverCodeInputs] = useState<Record<string, string>>({});
  const [handoverError, setHandoverError] = useState<Record<string, string>>({});
  const [handoverSuccess, setHandoverSuccess] = useState<Record<string, boolean>>({});
  const [verifyingClaimId, setVerifyingClaimId] = useState<string | null>(null);

  // Rejected claim resubmission state per claimId
  const [resubmitInputs, setResubmitInputs] = useState<Record<string, string>>({});
  const [resubmittingId, setResubmittingId] = useState<string | null>(null);
  const [resubmitError, setResubmitError] = useState<Record<string, string>>({});

  // Mutual review state per completed claimId
  const [reviewRatings, setReviewRatings] = useState<Record<string, '好评' | '中评' | '差评'>>({});
  const [reviewContents, setReviewContents] = useState<Record<string, string>>({});
  const [submittingReviewId, setSubmittingReviewId] = useState<string | null>(null);
  const [reviewError, setReviewError] = useState<Record<string, string>>({});

  const itemById = useMemo(() => new Map(items.map((i) => [i.id, i])), [items]);
  const selectedItem =
    claimableItems.find((i) => i.id === selectedItemId) || claimableItems[0];

  // Role-isolated claim list:
  // - Admin sees all claims across the campus
  // - Student sees claims where they are the claimant, loser, finder, or owner of the associated item
  const visibleClaims = useMemo(() => {
    const roleFiltered = isAdmin
      ? claims
      : claims.filter((c) => {
          const item = itemById.get(c.itemId);
          const { loserUid, finderUid } = resolveClaimRoleActors(c, item);
          return (
            c.claimantUid === currentUser.uid ||
            item?.ownerUid === currentUser.uid ||
            loserUid === currentUser.uid ||
            finderUid === currentUser.uid
          );
        });

    if (statusFilter === 'all') return roleFiltered;
    return roleFiltered.filter((c) => c.status === statusFilter);
  }, [claims, isAdmin, currentUser.uid, itemById, statusFilter]);

  const handleCreateQuickClaim = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedItem || !newClaimAnswer.trim()) return;
    if (selectedItem.ownerUid === currentUser.uid) {
      setClaimErrorMsg('不能对本人发布的帖子提交认领或归还申请');
      return;
    }
    setClaimErrorMsg(null);
    setSubmittingNewClaim(true);
    try {
      await createClaimRequest({
        item: selectedItem,
        verificationAnswer: newClaimAnswer.trim(),
        handoverMode: newClaimMode,
        meetingNote: newClaimMeetingNote.trim() || undefined,
        actor: currentUser,
      });
      setNewClaimAnswer('');
      setNewClaimMeetingNote('');
      setShowNewClaimSheet(false);
      await onDataMutated();
    } catch (err) {
      setClaimErrorMsg(err instanceof Error ? err.message : '提交认领或归还申请失败');
    } finally {
      setSubmittingNewClaim(false);
    }
  };

  const handleResubmitRejectedClaim = async (claim: ClaimRecord, item: LostFoundItem) => {
    const nextAns = (resubmitInputs[claim.id] || '').trim();
    if (!nextAns) {
      setResubmitError((prev) => ({
        ...prev,
        [claim.id]: '请补充更具体的物品独有特征后再提交',
      }));
      return;
    }
    setResubmitError((prev) => ({ ...prev, [claim.id]: '' }));
    setResubmittingId(claim.id);
    try {
      await createClaimRequest({
        item,
        matchId: claim.matchId,
        verificationAnswer: nextAns,
        handoverMode: claim.handoverMode,
        meetingNote: claim.meetingNote,
        actor: currentUser,
      });
      setResubmitInputs((prev) => ({ ...prev, [claim.id]: '' }));
      await onDataMutated();
    } catch (err) {
      setResubmitError((prev) => ({
        ...prev,
        [claim.id]: err instanceof Error ? err.message : '重新提交失败',
      }));
    } finally {
      setResubmittingId(null);
    }
  };

  const handleClaimDecision = async (
    claim: ClaimRecord,
    decision: 'approved_handover' | 'rejected',
    chosenMode: HandoverMode
  ) => {
    setReviewingClaimId(claim.id);
    try {
      const item = itemById.get(claim.itemId);
      const defaultNote =
        decision === 'approved_handover'
          ? chosenMode === 'service_center'
            ? '特征核对一致，已选择服务中心代管领取（行政楼 105 室 · 苏老师），请失主凭 6 位交接码领取。'
            : '对方同学已确认特征一致，已为失主生成 6 位交接码，请双方私信约定校内时间地点当面交付。'
          : '特征细节暂未对齐，请私信沟通或补充更具体的特征细节后重新提交。';
      await confirmOrRejectClaim(claim, item, decision, defaultNote, currentUser, {
        handoverMode: chosenMode,
      });
      await onDataMutated();
    } finally {
      setReviewingClaimId(null);
    }
  };

  const handleToggleHandoverMode = async (
    claim: ClaimRecord,
    item: LostFoundItem | undefined,
    nextMode: HandoverMode
  ) => {
    setSwitchingModeClaimId(claim.id);
    try {
      await updateClaimHandoverMode(
        claim,
        item,
        nextMode,
        nextMode === 'service_center'
          ? '物品转交行政楼 105 室失物招领服务中心代管，请失主凭 6 位交接码找苏老师领取。'
          : '双方改为私信约定校内地点当面交付，查验无误后出示 6 位交接码核销。',
        currentUser
      );
      await onDataMutated();
    } finally {
      setSwitchingModeClaimId(null);
    }
  };

  const handleVerifyHandover = async (claim: ClaimRecord) => {
    const inputVal = (handoverCodeInputs[claim.id] || '').trim();
    if (!inputVal) {
      setHandoverError((prev) => ({
        ...prev,
        [claim.id]: '请输入失主出示的 6 位数字交接码',
      }));
      return;
    }
    const item = itemById.get(claim.itemId);
    const { loserUid, finderUid } = resolveClaimRoleActors(claim, item);
    const canVerify =
      isAdmin || Boolean(finderUid && currentUser.uid === finderUid && currentUser.uid !== loserUid);
    if (!canVerify) {
      setHandoverError((prev) => ({
        ...prev,
        [claim.id]: '仅实物持有人（拾主）或服务中心老师可核销交接码',
      }));
      return;
    }
    setHandoverError((prev) => ({ ...prev, [claim.id]: '' }));
    setVerifyingClaimId(claim.id);
    try {
      await verifyHandoverCodeAndComplete(claim, item, inputVal, currentUser);
      setHandoverSuccess((prev) => ({ ...prev, [claim.id]: true }));
      await onDataMutated();
    } catch (err) {
      setHandoverError((prev) => ({
        ...prev,
        [claim.id]: err instanceof Error ? err.message : '交接码核验未通过',
      }));
    } finally {
      setVerifyingClaimId(null);
    }
  };

  const handleSubmitMutualReview = async (claim: ClaimRecord, item?: LostFoundItem) => {
    const rating = reviewRatings[claim.id] || '好评';
    const content = (reviewContents[claim.id] || '').trim();
    if (!content) {
      setReviewError((prev) => ({ ...prev, [claim.id]: '请填写简短的交接评价内容' }));
      return;
    }
    setReviewError((prev) => ({ ...prev, [claim.id]: '' }));
    setSubmittingReviewId(claim.id);
    try {
      await submitHandoverMutualReview({
        claim,
        item,
        rating,
        content,
        actor: currentUser,
      });
      setReviewContents((prev) => ({ ...prev, [claim.id]: '' }));
      await onDataMutated();
    } catch (err) {
      setReviewError((prev) => ({
        ...prev,
        [claim.id]: err instanceof Error ? err.message : '评价提交失败',
      }));
    } finally {
      setSubmittingReviewId(null);
    }
  };

  return (
    <div className="space-y-3.5">
      {/* Top Status Filter Bar + New Claim/Return Entry */}
      <div className="bg-white dark:bg-slate-900 rounded-2xl p-3 border border-slate-200/75 dark:border-slate-800 shadow-2xs space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1 bg-slate-100 dark:bg-slate-800 p-1 rounded-xl flex-1">
            {[
              { key: 'all' as const, label: '全部' },
              { key: 'pending_review' as const, label: '待确认' },
              { key: 'approved_handover' as const, label: '待交接' },
              { key: 'completed' as const, label: '已归还' },
            ].map((tab) => {
              const active = statusFilter === tab.key;
              return (
                <button
                  key={tab.key}
                  type="button"
                  onClick={() => setStatusFilter(tab.key)}
                  className={`flex-1 py-1.5 rounded-lg text-xs font-bold transition-colors cursor-pointer whitespace-nowrap ${
                    active
                      ? 'bg-white dark:bg-slate-900 text-slate-950 dark:text-white shadow-2xs'
                      : 'text-slate-500 dark:text-slate-400 hover:text-slate-800'
                  }`}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>

          <button
            type="button"
            onClick={() => {
              const nextOpen = !showNewClaimSheet;
              setShowNewClaimSheet(nextOpen);
              if (nextOpen && selectedItem) {
                setNewClaimMode(
                  selectedItem.ownerUid === 'admin_shx614519' ? 'service_center' : 'self_handover'
                );
              }
            }}
            className="px-3 py-2 rounded-xl bg-[#FFE14D] hover:bg-[#FFCC00] text-slate-950 text-xs font-extrabold flex items-center gap-1 shrink-0 cursor-pointer transition-colors"
          >
            <Plus className="w-3.5 h-3.5 stroke-[2.5]" />
            <span>认领 / 归还</span>
          </button>
        </div>

        {/* Collapsible New Claim / Return Clue Form */}
        {showNewClaimSheet &&
          (selectedItem ? (
            <form
              onSubmit={handleCreateQuickClaim}
              className="pt-2.5 border-t border-slate-100 dark:border-slate-800 space-y-2.5"
            >
              <div>
                <label className="block text-[11px] font-bold text-slate-600 dark:text-slate-300 mb-1">
                  选择他人发布的拾物帖（联系认领）或失物帖（提供归还）
                </label>
                <div className="relative">
                  <select
                    value={selectedItem.id}
                    onChange={(e) => {
                      const nextId = e.target.value;
                      setSelectedItemId(nextId);
                      const nextIt = claimableItems.find((i) => i.id === nextId);
                      if (nextIt) {
                        setNewClaimMode(
                          nextIt.ownerUid === 'admin_shx614519' ? 'service_center' : 'self_handover'
                        );
                      }
                      setClaimErrorMsg(null);
                    }}
                    className="w-full appearance-none pl-3 pr-8 py-2 text-xs font-medium bg-slate-50 dark:bg-slate-800 dark:text-white border border-slate-200 dark:border-slate-700 rounded-xl focus:outline-none focus:border-[#FF6B2C]"
                  >
                    {claimableItems.map((it) => (
                      <option key={it.id} value={it.id}>
                        [{it.type === 'lost' ? '失物 · 提供归还' : '拾物 · 申请认领'}] {it.title}
                      </option>
                    ))}
                  </select>
                  <ChevronDown className="w-4 h-4 text-slate-400 absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                </div>
              </div>

              {/* Handover Mode Selector */}
              <div className="space-y-1.5">
                <div className="text-[11px] font-bold text-slate-600 dark:text-slate-300">
                  选择交付方式（无需管理员审批，由双方同学直接确认）
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => setNewClaimMode('self_handover')}
                    className={`p-2 rounded-xl border text-left transition-all cursor-pointer ${
                      newClaimMode === 'self_handover'
                        ? 'bg-orange-50/80 dark:bg-orange-950/40 border-[#FF6B2C] text-slate-900 dark:text-white'
                        : 'bg-slate-50 dark:bg-slate-800/60 border-slate-200 dark:border-slate-700 text-slate-500 dark:text-slate-400'
                    }`}
                  >
                    <div className="flex items-center gap-1.5 text-xs font-extrabold">
                      <Users className="w-3.5 h-3.5 text-[#FF6B2C]" />
                      <span>自行约定交接</span>
                    </div>
                    <div className="text-[10px] text-slate-500 dark:text-slate-400 mt-0.5">
                      私信商量时间地点当面交付
                    </div>
                  </button>
                  <button
                    type="button"
                    onClick={() => setNewClaimMode('service_center')}
                    className={`p-2 rounded-xl border text-left transition-all cursor-pointer ${
                      newClaimMode === 'service_center'
                        ? 'bg-blue-50/80 dark:bg-blue-950/40 border-[#0066CC] text-slate-900 dark:text-white'
                        : 'bg-slate-50 dark:bg-slate-800/60 border-slate-200 dark:border-slate-700 text-slate-500 dark:text-slate-400'
                    }`}
                  >
                    <div className="flex items-center gap-1.5 text-xs font-extrabold">
                      <Building2 className="w-3.5 h-3.5 text-[#0066CC]" />
                      <span>放服务中心领取</span>
                    </div>
                    <div className="text-[10px] text-slate-500 dark:text-slate-400 mt-0.5">
                      寄存 105 服务台找苏老师领
                    </div>
                  </button>
                </div>
              </div>

              <div className="p-2.5 rounded-xl bg-slate-50 dark:bg-slate-800/70 text-xs text-slate-600 dark:text-slate-300">
                <span className="font-bold text-slate-800 dark:text-slate-100">特征核对问题：</span>
                {selectedItem.verificationQuestion || '请描述物品独有特征（如贴纸、尾号、磨损位置）'}
              </div>

              <input
                type="text"
                value={newClaimMeetingNote}
                onChange={(e) => setNewClaimMeetingNote(e.target.value)}
                placeholder={
                  newClaimMode === 'service_center'
                    ? '可选备注：预计何时放置/前往行政楼 105 服务中心领取'
                    : '可选备注：期望碰面的时间与地点（如今天下午下课二教门口）'
                }
                className="w-full px-3 py-1.5 text-xs bg-slate-50 dark:bg-slate-800 dark:text-white border border-slate-200 dark:border-slate-700 rounded-xl focus:outline-none focus:border-[#FF6B2C]"
              />

              <div className="flex items-center gap-2">
                <input
                  type="text"
                  required
                  value={newClaimAnswer}
                  onChange={(e) => setNewClaimAnswer(e.target.value)}
                  placeholder={
                    selectedItem.type === 'lost'
                      ? '填写拾获物品特征发送给失主确认...'
                      : '填写物品独有特征发送给拾主确认...'
                  }
                  className="flex-1 px-3 py-2 text-xs bg-slate-50 dark:bg-slate-800 dark:text-white border border-slate-200 dark:border-slate-700 rounded-xl focus:outline-none focus:border-[#FF6B2C]"
                />
                <button
                  type="submit"
                  disabled={submittingNewClaim || !newClaimAnswer.trim()}
                  className="px-4 py-2 rounded-xl bg-[#FF6B2C] hover:bg-[#E85A1E] text-white text-xs font-bold whitespace-nowrap cursor-pointer disabled:opacity-50"
                >
                  {submittingNewClaim
                    ? '提交中...'
                    : selectedItem.type === 'lost'
                    ? '发给失主确认'
                    : '发给拾主确认'}
                </button>
              </div>
              {claimErrorMsg && (
                <div className="text-[11px] font-semibold text-red-600">{claimErrorMsg}</div>
              )}
            </form>
          ) : (
            <div className="pt-2.5 border-t border-slate-100 dark:border-slate-800 text-xs text-slate-400 text-center py-3">
              当前暂无可申请认领或提供归还的他人发布物品
            </div>
          ))}
      </div>

      {/* Claim Cards List */}
      {visibleClaims.length === 0 ? (
        <div className="bg-white dark:bg-slate-900 rounded-3xl py-14 px-4 text-center border border-slate-200/75 dark:border-slate-800">
          <div className="text-xs font-bold text-slate-500 dark:text-slate-400">
            暂无认领或归还记录
          </div>
        </div>
      ) : (
        <div className="space-y-3">
          {visibleClaims.map((claim) => {
            const item = itemById.get(claim.itemId);
            const { claimType, loserUid, finderUid } = resolveClaimRoleActors(claim, item);
            const isReturnLostFlow = claimType === 'return_lost';
            const isMyClaimApplication = claim.claimantUid === currentUser.uid;
            const isLoser = Boolean(loserUid && currentUser.uid === loserUid);
            const isFinder = Boolean(
              finderUid && currentUser.uid === finderUid && currentUser.uid !== loserUid
            );
            const isCounterparty = Boolean(
              currentUser.uid !== claim.claimantUid &&
                (item?.ownerUid === currentUser.uid || (isReturnLostFlow ? isLoser : isFinder))
            );
            const canDecideClaim = isCounterparty || isAdmin;
            const canVerifyHandover = isAdmin || isFinder;
            const effectiveHandoverMode: HandoverMode =
              claim.handoverMode ||
              (finderUid === 'admin_shx614519' ? 'service_center' : 'self_handover');
            const selectedDecisionMode: HandoverMode =
              decisionModeByClaimId[claim.id] || effectiveHandoverMode;

            const partnerUid = isMyClaimApplication
              ? item?.ownerUid || (isReturnLostFlow ? loserUid : finderUid)
              : claim.claimantUid;
            const canOpenPartnerChat = Boolean(
              onOpenChat && partnerUid && partnerUid !== currentUser.uid
            );

            const cleanClaimantName = claim.claimantName.replace(/\s*\(.*?\)/g, '');
            const cleanPostOwnerName = (item?.ownerName || '失物招领中心').replace(
              /\s*\(.*?\)/g,
              ''
            );

            const canResubmitRejected =
              claim.status === 'rejected' &&
              isMyClaimApplication &&
              Boolean(
                item &&
                  item.status !== 'delisted' &&
                  item.status !== 'returned' &&
                  item.status !== 'handover'
              );

            const alreadyReviewedByMe = Boolean(
              claim.reviewedParticipantUids?.includes(currentUser.uid)
            );
            const canParticipateInReview =
              claim.status === 'completed' && (isLoser || isFinder);

            const statusLabel =
              claim.status === 'pending_review'
                ? effectiveHandoverMode === 'service_center'
                  ? '待服务中心/对方确认'
                  : '待对方同学确认'
                : claim.status === 'approved_handover'
                ? effectiveHandoverMode === 'service_center'
                  ? '待服务中心领取'
                  : '待自行当面交接'
                : claim.status === 'completed'
                ? '已归还'
                : '需补充特征';

            const statusTone =
              claim.status === 'completed'
                ? 'text-emerald-700 dark:text-emerald-400'
                : claim.status === 'approved_handover'
                ? 'text-[#0066CC] dark:text-blue-400'
                : claim.status === 'pending_review'
                ? 'text-[#FF5000] dark:text-orange-400'
                : 'text-red-600 dark:text-red-400';

            const relationTitle = isReturnLostFlow
              ? isMyClaimApplication
                ? '我提供归还线索'
                : `归还线索提供人：${cleanClaimantName}`
              : isMyClaimApplication
              ? '我申请认领'
              : `认领申请人：${cleanClaimantName}`;

            return (
              <div
                key={claim.id}
                className="bg-white dark:bg-slate-900 rounded-3xl p-4 border border-slate-200/80 dark:border-slate-800 shadow-2xs space-y-3.5"
              >
                {/* Top Header: Role Relation + Status */}
                <div className="flex items-center justify-between text-xs pb-2.5 border-b border-slate-100 dark:border-slate-800">
                  <div className="flex items-center gap-1.5 text-slate-600 dark:text-slate-300 min-w-0">
                    <span
                      className={`px-1.5 py-0.5 rounded text-[10px] font-bold shrink-0 ${
                        isReturnLostFlow
                          ? 'bg-orange-50 text-[#FF5000] dark:bg-orange-950/60 dark:text-orange-300'
                          : 'bg-blue-50 text-[#0066CC] dark:bg-blue-950/60 dark:text-blue-300'
                      }`}
                    >
                      {isReturnLostFlow ? '失物归还' : '拾物认领'}
                    </span>
                    <span className="font-bold text-slate-900 dark:text-white truncate">
                      {relationTitle}
                    </span>
                    <span className="shrink-0">·</span>
                    <span className="font-mono text-[11px] text-slate-400 shrink-0">
                      {claim.createdAt.slice(5, 16).replace('T', ' ')}
                    </span>
                  </div>
                  <span className={`font-extrabold shrink-0 ml-2 ${statusTone}`}>
                    {statusLabel}
                  </span>
                </div>

                {/* Associated Item Summary Row + Quick Private Chat Button */}
                <div className="flex items-center gap-3">
                  {item && (
                    <ResilientItemImage
                      src={item.imageUrl}
                      alt={item.title}
                      category={item.campusCategory}
                      className="w-16 h-16 rounded-2xl object-cover border border-slate-200 dark:border-slate-700 shrink-0"
                    />
                  )}
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="text-xs font-bold text-slate-900 dark:text-white line-clamp-1">
                      {claim.itemTitle || item?.title}
                    </div>
                    {item && (
                      <div className="text-[11px] text-slate-500 dark:text-slate-400 flex items-center gap-1 truncate">
                        <MapPin className="w-3 h-3 text-slate-400 shrink-0" />
                        <span className="truncate">{item.location}</span>
                      </div>
                    )}
                    <div className="flex items-center justify-between gap-2 pt-0.5">
                      <span className="text-[11px] text-slate-400 truncate">
                        {isReturnLostFlow ? '失主：' : '拾主：'}
                        {cleanPostOwnerName}
                      </span>
                      {canOpenPartnerChat && (
                        <button
                          type="button"
                          onClick={() => onOpenChat?.(claim.itemId, partnerUid)}
                          className="px-2.5 py-1 rounded-lg bg-orange-50 hover:bg-orange-100 dark:bg-orange-950/60 text-[#FF5000] dark:text-orange-300 text-[11px] font-bold flex items-center gap-1 shrink-0 cursor-pointer transition-colors"
                        >
                          <MessageCircle className="w-3 h-3" />
                          <span>私信商量交付</span>
                        </button>
                      )}
                    </div>
                  </div>
                </div>

                {/* Handover Mode Info Strip */}
                <div
                  className={`px-3 py-2 rounded-2xl border text-[11px] flex items-start justify-between gap-2 ${
                    effectiveHandoverMode === 'service_center'
                      ? 'bg-blue-50/70 dark:bg-blue-950/40 border-blue-200/70 dark:border-blue-800/60 text-[#0055AA] dark:text-blue-200'
                      : 'bg-emerald-50/70 dark:bg-emerald-950/35 border-emerald-200/70 dark:border-emerald-800/60 text-emerald-800 dark:text-emerald-200'
                  }`}
                >
                  <div className="flex items-start gap-2 min-w-0">
                    {effectiveHandoverMode === 'service_center' ? (
                      <Building2 className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                    ) : (
                      <Users className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                    )}
                    <div className="min-w-0 space-y-0.5">
                      <div className="font-extrabold">
                        {effectiveHandoverMode === 'service_center'
                          ? '交付方式：服务中心代管领取（行政楼 105 室 · 苏老师）'
                          : '交付方式：双方同学自行约定当面交接（免管理员审核）'}
                      </div>
                      {claim.meetingNote && (
                        <div className="opacity-85 leading-relaxed">{claim.meetingNote}</div>
                      )}
                    </div>
                  </div>
                </div>

                {/* Verification Q&A Card */}
                <div className="p-3 rounded-2xl bg-slate-50 dark:bg-slate-800/75 border border-slate-200/60 dark:border-slate-700/70 text-xs space-y-1.5">
                  <div className="text-slate-500 dark:text-slate-400">
                    核对问题：
                    {claim.verificationQuestion ||
                      item?.verificationQuestion ||
                      '物品细节特征核对'}
                  </div>
                  <div className="text-slate-900 dark:text-slate-100 font-semibold">
                    特征回答：{claim.verificationAnswer}
                  </div>
                  {claim.reviewNote && (
                    <div className="text-slate-600 dark:text-slate-300 pt-1.5 border-t border-slate-200/60 dark:border-slate-700 text-[11px]">
                      确认备注：{claim.reviewNote}
                    </div>
                  )}
                </div>

                {/* 1. PENDING_REVIEW STATE: Counterparty Student Confirms Directly (No Admin Bottleneck) */}
                {claim.status === 'pending_review' &&
                  (canDecideClaim ? (
                    <div className="p-3 rounded-2xl bg-amber-50/60 dark:bg-amber-950/25 border border-amber-200/70 dark:border-amber-800/60 space-y-2.5">
                      <div className="text-xs font-bold text-slate-800 dark:text-slate-100">
                        {isCounterparty && !isAdmin
                          ? '核对对方特征（确认后直接生成交接码，无需管理员审核）：'
                          : '服务中心 / 管理员协助确认：'}
                      </div>

                      <div className="grid grid-cols-2 gap-1.5">
                        <button
                          type="button"
                          onClick={() =>
                            setDecisionModeByClaimId((prev) => ({
                              ...prev,
                              [claim.id]: 'self_handover',
                            }))
                          }
                          className={`px-2.5 py-1.5 rounded-xl text-[11px] font-bold border flex items-center justify-center gap-1 cursor-pointer transition-colors ${
                            selectedDecisionMode === 'self_handover'
                              ? 'bg-emerald-600 text-white border-emerald-600'
                              : 'bg-white dark:bg-slate-800 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700'
                          }`}
                        >
                          <Users className="w-3.5 h-3.5" />
                          <span>双方自行当面交接</span>
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            setDecisionModeByClaimId((prev) => ({
                              ...prev,
                              [claim.id]: 'service_center',
                            }))
                          }
                          className={`px-2.5 py-1.5 rounded-xl text-[11px] font-bold border flex items-center justify-center gap-1 cursor-pointer transition-colors ${
                            selectedDecisionMode === 'service_center'
                              ? 'bg-[#0066CC] text-white border-[#0066CC]'
                              : 'bg-white dark:bg-slate-800 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700'
                          }`}
                        >
                          <Building2 className="w-3.5 h-3.5" />
                          <span>放服务中心找老师领</span>
                        </button>
                      </div>

                      <div className="flex items-center justify-end gap-2">
                        <button
                          type="button"
                          disabled={reviewingClaimId === claim.id}
                          onClick={() =>
                            handleClaimDecision(claim, 'rejected', selectedDecisionMode)
                          }
                          className="px-3.5 py-1.5 rounded-xl bg-white hover:bg-red-50 dark:bg-slate-800 text-red-600 dark:text-red-400 border border-slate-200 dark:border-slate-700 text-xs font-bold flex items-center gap-1 cursor-pointer transition-colors disabled:opacity-50"
                        >
                          <XCircle className="w-3.5 h-3.5" />
                          <span>特征不符</span>
                        </button>
                        <button
                          type="button"
                          disabled={reviewingClaimId === claim.id}
                          onClick={() =>
                            handleClaimDecision(claim, 'approved_handover', selectedDecisionMode)
                          }
                          className="px-3.5 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold flex items-center gap-1 cursor-pointer transition-colors disabled:opacity-50"
                        >
                          <ShieldCheck className="w-3.5 h-3.5" />
                          <span>
                            {reviewingClaimId === claim.id
                              ? '处理中...'
                              : '确认无误，进入交接'}
                          </span>
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="px-3.5 py-2.5 rounded-2xl bg-orange-50/80 dark:bg-orange-950/40 border border-orange-200/70 dark:border-orange-900/60 flex items-center gap-2 text-xs text-[#FF5000] dark:text-orange-300 font-semibold">
                      <Clock className="w-4 h-4 shrink-0" />
                      <span>
                        {effectiveHandoverMode === 'service_center'
                          ? `已选择服务中心领取，等待对方（${cleanPostOwnerName}）或苏老师确认后生成 6 位领取码`
                          : `已发给对方同学（${cleanPostOwnerName}）核对，可点击上方「私信商量交付」约定时间地点`}
                      </span>
                    </div>
                  ))}

                {/* 2. REJECTED STATE: Resubmission Entry for Claimant */}
                {canResubmitRejected && item && (
                  <div className="p-3 rounded-2xl bg-red-50/60 dark:bg-red-950/30 border border-red-200/70 dark:border-red-900/60 space-y-2">
                    <div className="text-xs font-bold text-red-700 dark:text-red-300 flex items-center gap-1.5">
                      <RefreshCw className="w-3.5 h-3.5" />
                      <span>补充独有特征重新发给对方核对</span>
                    </div>
                    <div className="flex items-center gap-2">
                      <input
                        type="text"
                        value={resubmitInputs[claim.id] ?? ''}
                        onChange={(e) =>
                          setResubmitInputs((prev) => ({
                            ...prev,
                            [claim.id]: e.target.value,
                          }))
                        }
                        placeholder="请补充更准确的贴纸、尾号、划痕等细节..."
                        className="flex-1 px-3 py-1.5 text-xs bg-white dark:bg-slate-800 dark:text-white border border-red-200 dark:border-red-800 rounded-xl focus:outline-none focus:border-[#FF6B2C]"
                      />
                      <button
                        type="button"
                        disabled={resubmittingId === claim.id}
                        onClick={() => handleResubmitRejectedClaim(claim, item)}
                        className="px-3.5 py-1.5 rounded-xl bg-[#FF6B2C] hover:bg-[#E85A1E] text-white text-xs font-bold shrink-0 cursor-pointer disabled:opacity-50"
                      >
                        {resubmittingId === claim.id ? '提交中...' : '重新提交'}
                      </button>
                    </div>
                    {resubmitError[claim.id] && (
                      <div className="text-[11px] font-semibold text-red-600">
                        {resubmitError[claim.id]}
                      </div>
                    )}
                  </div>
                )}

                {/* 3. APPROVED_HANDOVER STATE: Strict One-Way Voucher Protocol + Anytime Mode Switch */}
                {claim.status === 'approved_handover' && (
                  <div className="p-4 rounded-2xl bg-slate-900 text-white space-y-3.5">
                    {isLoser ? (
                      /* Loser Side ONLY: Displays the 6-digit handoverCode + QR code (no verification input) */
                      <>
                        <div className="flex items-center justify-between gap-4">
                          <div className="space-y-1.5">
                            <div className="flex items-center gap-1.5 text-xs text-amber-300 font-bold">
                              <QrCode className="w-4 h-4" />
                              <span>
                                {effectiveHandoverMode === 'service_center'
                                  ? '服务中心领取凭证'
                                  : '当面交接凭证'}
                              </span>
                            </div>
                            <div className="text-[11px] text-slate-400">6 位交接码</div>
                            <div
                              data-testid={`loser-handover-code-${claim.id}`}
                              className="text-3xl font-mono font-black tracking-widest text-white tabular-nums"
                            >
                              {claim.handoverCode}
                            </div>
                          </div>

                          <div className="shrink-0 flex flex-col items-center bg-white p-2 rounded-2xl">
                            <QrCodeSvg
                              payload={claim.qrPayload || claim.handoverCode}
                              size={104}
                            />
                          </div>
                        </div>

                        <div className="pt-2.5 border-t border-slate-800 flex items-center gap-2 text-xs text-amber-300/90 font-medium">
                          <CheckCircle2 className="w-4 h-4 shrink-0" />
                          <span>
                            {effectiveHandoverMode === 'service_center'
                              ? '前往行政楼 105 室失物招领中心，查验实物无误后出示给苏老师核销'
                              : '与对方同学当面查验实物无误后出示核销，请勿提前泄露'}
                          </span>
                        </div>
                      </>
                    ) : canVerifyHandover ? (
                      /* Finder / Admin Side ONLY: Displays ONLY the 6-digit verification input box */
                      <>
                        <div className="space-y-1">
                          <div className="flex items-center gap-1.5 text-xs text-amber-300 font-bold">
                            <KeyRound className="w-4 h-4" />
                            <span>交接核销</span>
                          </div>
                          <p className="text-[11px] text-slate-300 leading-relaxed">
                            {effectiveHandoverMode === 'service_center'
                              ? '物品放至行政楼 105 室服务台后，由苏老师或拾主输入失主 6 位交接码完成核销'
                              : '与失主当面交付物品后，输入对方出示的 6 位交接码完成归还（自动结算悬赏）'}
                          </p>
                        </div>

                        <div className="pt-1 flex items-center gap-2">
                          <div className="flex-1 flex items-center gap-2 bg-slate-800 rounded-xl px-3 py-2 border border-slate-700">
                            <KeyRound className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                            <input
                              type="text"
                              inputMode="numeric"
                              maxLength={6}
                              value={handoverCodeInputs[claim.id] ?? ''}
                              onChange={(e) =>
                                setHandoverCodeInputs((prev) => ({
                                  ...prev,
                                  [claim.id]: e.target.value.replace(/\D/g, '').slice(0, 6),
                                }))
                              }
                              placeholder="请输入失主出示的 6 位交接码"
                              className="w-full bg-transparent text-xs font-mono text-white placeholder:text-slate-500 focus:outline-none"
                            />
                          </div>
                          <button
                            type="button"
                            disabled={verifyingClaimId === claim.id}
                            onClick={() => handleVerifyHandover(claim)}
                            className="px-4 py-2 rounded-xl bg-[#FFE14D] hover:bg-[#FFCC00] text-slate-950 text-xs font-extrabold cursor-pointer whitespace-nowrap disabled:opacity-50"
                          >
                            {verifyingClaimId === claim.id ? '核验中...' : '确认交接归还'}
                          </button>
                        </div>

                        {handoverError[claim.id] && (
                          <div className="text-xs text-red-400 flex items-center gap-1.5">
                            <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                            <span>{handoverError[claim.id]}</span>
                          </div>
                        )}
                      </>
                    ) : null}

                    {/* Quick Switch Between Self-Handover and Service Center */}
                    {(isLoser || isFinder || isAdmin) && finderUid !== 'admin_shx614519' && (
                      <div className="pt-2 border-t border-slate-800 flex items-center justify-between gap-2">
                        <span className="text-[11px] text-slate-400">
                          {effectiveHandoverMode === 'self_handover'
                            ? '时间对不上不便碰面？'
                            : '已约好时间想当面交接？'}
                        </span>
                        <button
                          type="button"
                          disabled={switchingModeClaimId === claim.id}
                          onClick={() =>
                            handleToggleHandoverMode(
                              claim,
                              item,
                              effectiveHandoverMode === 'self_handover'
                                ? 'service_center'
                                : 'self_handover'
                            )
                          }
                          className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-[11px] font-bold flex items-center gap-1 cursor-pointer transition-colors disabled:opacity-50"
                        >
                          <ArrowLeftRight className="w-3 h-3" />
                          <span>
                            {switchingModeClaimId === claim.id
                              ? '切换中...'
                              : effectiveHandoverMode === 'self_handover'
                              ? '改放服务中心找老师领'
                              : '改回双方自行当面交接'}
                          </span>
                        </button>
                      </div>
                    )}
                  </div>
                )}

                {/* 4. COMPLETED STATE: Completion Banner + Real Mutual Review Entry */}
                {claim.status === 'completed' && (
                  <div className="space-y-2.5">
                    <div className="p-3.5 rounded-2xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200/80 dark:border-emerald-800/70 flex items-center gap-2 text-xs text-emerald-800 dark:text-emerald-300 font-bold">
                      <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                      <span>
                        {handoverSuccess[claim.id] ? '交接核销成功，物品已归还' : '已完成交接归还'}
                      </span>
                    </div>

                    {canParticipateInReview && (
                      <div className="p-3.5 rounded-2xl bg-slate-50 dark:bg-slate-800/80 border border-slate-200/75 dark:border-slate-700 space-y-2.5">
                        {alreadyReviewedByMe ? (
                          <div className="flex items-center gap-1.5 text-xs font-semibold text-emerald-700 dark:text-emerald-400">
                            <Star className="w-3.5 h-3.5 fill-current" />
                            <span>已完成本次交接评价</span>
                          </div>
                        ) : (
                          <>
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-xs font-bold text-slate-800 dark:text-slate-100 flex items-center gap-1.5">
                                <Star className="w-3.5 h-3.5 text-amber-500 fill-amber-400" />
                                <span>评价本次交接（{isLoser ? '评价拾主' : '评价失主'}）</span>
                              </span>
                              <div className="flex items-center gap-1">
                                {(['好评', '中评', '差评'] as const).map((rt) => {
                                  const currentRt = reviewRatings[claim.id] || '好评';
                                  const active = currentRt === rt;
                                  return (
                                    <button
                                      key={rt}
                                      type="button"
                                      onClick={() =>
                                        setReviewRatings((prev) => ({ ...prev, [claim.id]: rt }))
                                      }
                                      className={`px-2 py-0.5 rounded-lg text-[11px] font-bold cursor-pointer transition-colors ${
                                        active
                                          ? 'bg-[#FF6B2C] text-white'
                                          : 'bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700'
                                      }`}
                                    >
                                      {rt}
                                    </button>
                                  );
                                })}
                              </div>
                            </div>

                            <div className="flex items-center gap-2">
                              <input
                                type="text"
                                value={reviewContents[claim.id] ?? ''}
                                onChange={(e) =>
                                  setReviewContents((prev) => ({
                                    ...prev,
                                    [claim.id]: e.target.value,
                                  }))
                                }
                                placeholder={
                                  isLoser
                                    ? '感谢热心拾获归还，写下您的感谢评价...'
                                    : '写下对失主沟通与交接的评价...'
                                }
                                className="flex-1 px-3 py-1.5 text-xs bg-white dark:bg-slate-900 dark:text-white border border-slate-200 dark:border-slate-700 rounded-xl focus:outline-none focus:border-[#FF6B2C]"
                              />
                              <button
                                type="button"
                                disabled={submittingReviewId === claim.id}
                                onClick={() => handleSubmitMutualReview(claim, item)}
                                className="px-3.5 py-1.5 rounded-xl bg-slate-900 hover:bg-slate-800 dark:bg-[#FF6B2C] text-white text-xs font-bold shrink-0 cursor-pointer disabled:opacity-50"
                              >
                                {submittingReviewId === claim.id ? '提交中...' : '提交评价'}
                              </button>
                            </div>

                            {reviewError[claim.id] && (
                              <div className="text-[11px] font-semibold text-red-600">
                                {reviewError[claim.id]}
                              </div>
                            )}
                          </>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
