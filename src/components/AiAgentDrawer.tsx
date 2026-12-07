/**
 * 智寻小助手抽屉组件
 *
 * 提供校园失物招领指南查询、相似物品查找、快速起草发布内容以及个人进度查询。
 */

import React, { useEffect, useRef, useState } from 'react';
import {
  Bot,
  Sparkles,
  Send,
  X,
  BookOpen,
  MapPin,
  ChevronRight,
  FilePlus2,
  Loader2,
  Trash2,
  AlertCircle,
} from 'lucide-react';
import { CampusCategory, CampusLocationArea, LostFoundItem, UserProfile } from '../types/models';
import { ResilientItemImage } from './QrCodeSvg';

export interface AgentPublishDraft {
  type: 'lost' | 'found';
  title: string;
  description: string;
  campusCategory: CampusCategory;
  color?: string;
  brand?: string;
  locationArea: CampusLocationArea | string;
  locationDetail?: string;
  rewardAmount?: number;
  verificationQuestion?: string;
}

interface RagSource {
  id: string;
  category: string;
  title: string;
  source: string;
  content: string;
  score: number;
}

interface ChatTurn {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  isError?: boolean;
  isStreaming?: boolean;
  statusText?: string;
  ragSources?: RagSource[];
  recommendedItems?: LostFoundItem[];
  publishDraft?: AgentPublishDraft | null;
}

interface AiAgentDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  currentUser: UserProfile | null;
  onOpenItemDetail: (item: LostFoundItem) => void;
  onApplyPublishDraft: (draft: AgentPublishDraft) => void;
}

const WELCOME_TURN: ChatTurn = {
  id: 'welcome',
  role: 'assistant',
  content:
    '你好，我是智寻小助手。\n\n可以随时告诉我你丢了或捡到了什么，也可以直接问我校园卡挂失、暂存点位置、认领交接或悬赏相关问题。',
};

const QUICK_PROMPTS = [
  {
    label: '一卡通丢了怎么挂失？',
    badge: '挂失指南',
    text: '我的校园一卡通在食堂丢了，怎么挂失和补办？各楼宇有暂存点吗？',
  },
  {
    label: '找图书馆的银色电脑',
    badge: '找线索',
    text: '我在图书馆四楼丢了一台银色 MacBook Pro，外壳有贴纸，帮我看看有没有人捡到？',
  },
  {
    label: '帮写一条丢耳机寻物帖',
    badge: '快速发帖',
    text: '帮我写一条寻物帖：今天下午在三教201丢了一个白色 AirPods Pro 耳机充电盒，愿意悬赏20元。',
  },
  {
    label: '查我的认领与余额',
    badge: '我的进度',
    text: '帮我查一下我目前的发帖、认领进度和钱包余额。',
  },
  {
    label: '校内哪些地方最常丢东西？',
    badge: '热门地点',
    text: '看看学校目前哪些地方最容易丢东西？',
  },
];

export const AiAgentDrawer: React.FC<AiAgentDrawerProps> = ({
  isOpen,
  onClose,
  currentUser,
  onOpenItemDetail,
  onApplyPublishDraft,
}) => {
  const [turns, setTurns] = useState<ChatTurn[]>([WELCOME_TURN]);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [expandedRagIds, setExpandedRagIds] = useState<Record<string, boolean>>({});
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      abortControllerRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [turns, sending, isOpen]);

  if (!isOpen) return null;

  const updateAssistantTurn = (
    aiTurnId: string,
    updater: (prevTurn: ChatTurn) => ChatTurn
  ) => {
    setTurns((prev) =>
      prev.map((t) => (t.id === aiTurnId ? updater(t) : t))
    );
  };

  const sendMessage = async (overrideText?: string) => {
    const text = (overrideText ?? input).trim();
    if (!text || sending) return;

    const nowTs = Date.now();
    const userTurn: ChatTurn = {
      id: `user_${nowTs}`,
      role: 'user',
      content: text,
    };
    const aiTurnId = `ai_${nowTs}`;
    const placeholderTurn: ChatTurn = {
      id: aiTurnId,
      role: 'assistant',
      content: '',
      isStreaming: true,
      statusText: '正在思考...',
    };

    const nextHistory = [
      ...turns.filter((t) => t.id !== 'welcome' && !t.isError && !t.isStreaming && t.content.trim()),
      userTurn,
    ];
    setTurns((prev) => [...prev, userTurn, placeholderTurn]);
    if (!overrideText) setInput('');
    setSending(true);

    abortControllerRef.current?.abort();
    const controller = new AbortController();
    abortControllerRef.current = controller;

    const requestBody = JSON.stringify({
      messages: nextHistory.slice(-10).map((t) => ({
        role: t.role,
        content: t.content,
      })),
      currentUser: currentUser
        ? {
            uid: currentUser.uid,
            displayName: currentUser.displayName,
            role: currentUser.role,
            walletBalance: currentUser.walletBalance,
          }
        : {
            uid: 'guest',
            displayName: '未登录访客',
            role: 'student',
          },
    });

    try {
      const resp = await fetch('/api/agent/chat/stream', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
        },
        signal: controller.signal,
        body: requestBody,
      });

      const contentType = resp.headers.get('content-type') || '';
      if (!resp.ok || !contentType.includes('text/event-stream') || !resp.body) {
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok) {
          const errText =
            typeof data?.error === 'string' && data.error.trim()
              ? data.error.trim()
              : '小助手暂时忙碌，请稍后再试。';
          updateAssistantTurn(aiTurnId, () => ({
            id: aiTurnId,
            role: 'assistant',
            isError: true,
            isStreaming: false,
            content: errText,
          }));
          return;
        }
        updateAssistantTurn(aiTurnId, () => ({
          id: aiTurnId,
          role: 'assistant',
          isStreaming: false,
          content: String(data.reply || '已为你整理好相关结果，请查看下方卡片。'),
          ragSources: Array.isArray(data.ragSources) ? data.ragSources : [],
          recommendedItems: Array.isArray(data.recommendedItems) ? data.recommendedItems : [],
          publishDraft: data.publishDraft || null,
        }));
        return;
      }

      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let sseBuffer = '';

      const handleSseFrame = (rawFrame: string) => {
        const lines = rawFrame.split('\n');
        let eventType = 'message';
        const dataLines: string[] = [];
        for (const line of lines) {
          if (line.startsWith('event:')) {
            eventType = line.slice(6).trim();
          } else if (line.startsWith('data:')) {
            dataLines.push(line.slice(5).trim());
          }
        }
        if (dataLines.length === 0) return;
        let payload: any;
        try {
          payload = JSON.parse(dataLines.join('\n'));
        } catch {
          return;
        }

        if (eventType === 'status') {
          const nextStatus =
            typeof payload?.text === 'string'
              ? payload.text
              : typeof payload?.status === 'string'
              ? payload.status
              : '';
          if (nextStatus) {
            updateAssistantTurn(aiTurnId, (prevTurn) =>
              prevTurn.content
                ? prevTurn
                : { ...prevTurn, statusText: nextStatus }
            );
          }
        } else if (eventType === 'meta') {
          updateAssistantTurn(aiTurnId, (prevTurn) => ({
            ...prevTurn,
            ragSources: Array.isArray(payload?.ragSources)
              ? payload.ragSources
              : prevTurn.ragSources,
            recommendedItems: Array.isArray(payload?.recommendedItems)
              ? payload.recommendedItems
              : prevTurn.recommendedItems,
            publishDraft:
              payload?.publishDraft !== undefined
                ? payload.publishDraft
                : prevTurn.publishDraft,
          }));
        } else if (eventType === 'delta') {
          const chunkText = typeof payload?.text === 'string' ? payload.text : '';
          if (chunkText) {
            updateAssistantTurn(aiTurnId, (prevTurn) => ({
              ...prevTurn,
              content: prevTurn.content + chunkText,
              statusText: undefined,
            }));
          }
        } else if (eventType === 'done') {
          updateAssistantTurn(aiTurnId, (prevTurn) => ({
            ...prevTurn,
            isStreaming: false,
            statusText: undefined,
            content:
              prevTurn.content.trim() ||
              String(payload?.reply || '已为你整理好相关结果，请查看下方卡片。'),
            ragSources: Array.isArray(payload?.ragSources)
              ? payload.ragSources
              : prevTurn.ragSources || [],
            recommendedItems: Array.isArray(payload?.recommendedItems)
              ? payload.recommendedItems
              : prevTurn.recommendedItems || [],
            publishDraft:
              payload?.publishDraft !== undefined
                ? payload.publishDraft
                : prevTurn.publishDraft || null,
          }));
        } else if (eventType === 'error') {
          const errText =
            typeof payload?.error === 'string' && payload.error.trim()
              ? payload.error.trim()
              : '小助手暂时忙碌，请稍后再试。';
          updateAssistantTurn(aiTurnId, () => ({
            id: aiTurnId,
            role: 'assistant',
            isError: true,
            isStreaming: false,
            content: errText,
          }));
        }
      };

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        sseBuffer += decoder.decode(value, { stream: true });
        let boundaryIdx = sseBuffer.indexOf('\n\n');
        while (boundaryIdx !== -1) {
          const frame = sseBuffer.slice(0, boundaryIdx).trim();
          sseBuffer = sseBuffer.slice(boundaryIdx + 2);
          if (frame) handleSseFrame(frame);
          boundaryIdx = sseBuffer.indexOf('\n\n');
        }
      }

      const trailing = (sseBuffer + decoder.decode()).trim();
      if (trailing) {
        handleSseFrame(trailing);
      }

      updateAssistantTurn(aiTurnId, (prevTurn) =>
        prevTurn.isStreaming
          ? {
              ...prevTurn,
              isStreaming: false,
              statusText: undefined,
              content: prevTurn.content || '已为你整理好相关结果，请查看下方卡片。',
            }
          : prevTurn
      );
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        return;
      }
      updateAssistantTurn(aiTurnId, () => ({
        id: aiTurnId,
        role: 'assistant',
        isError: true,
        isStreaming: false,
        content: '网络连接异常，请稍后重试。',
      }));
    } finally {
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null;
      }
      setSending(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[80] bg-slate-950/60 backdrop-blur-xs flex items-end sm:items-center justify-center p-0 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label="智寻小助手"
    >
      <div className="bg-[#F5F6F8] dark:bg-slate-950 w-full max-w-md h-[88vh] sm:h-[82vh] rounded-t-3xl sm:rounded-3xl shadow-2xl overflow-hidden flex flex-col border border-slate-200/80 dark:border-slate-800">
        {/* Top Header */}
        <div className="px-4 py-3 bg-gradient-to-r from-slate-900 via-[#112447] to-slate-900 text-white flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-9 h-9 rounded-2xl bg-gradient-to-br from-[#FF6B2C] to-amber-400 flex items-center justify-center shadow-sm shrink-0">
              <Bot className="w-5 h-5 text-white" />
            </div>
            <div className="min-w-0">
              <div className="text-sm font-extrabold truncate">智寻小助手</div>
              <div className="text-[11px] text-slate-300 truncate mt-0.5">
                校园寻物 · 挂失指南
              </div>
            </div>
          </div>

          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={() => {
                abortControllerRef.current?.abort();
                abortControllerRef.current = null;
                setSending(false);
                setTurns([WELCOME_TURN]);
                setExpandedRagIds({});
              }}
              title="清空对话"
              className="p-2 rounded-full hover:bg-white/10 text-slate-300 hover:text-white cursor-pointer transition-colors"
            >
              <Trash2 className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={onClose}
              title="关闭"
              className="p-2 rounded-full hover:bg-white/10 text-slate-300 hover:text-white cursor-pointer transition-colors"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Chat Scroll Body */}
        <div ref={scrollRef} className="flex-1 overflow-y-auto px-3.5 py-3.5 space-y-3.5">
          {turns.map((turn) => {
            const isUser = turn.role === 'user';
            return (
              <div
                key={turn.id}
                className={`flex flex-col gap-2 ${isUser ? 'items-end' : 'items-start'}`}
              >
                {/* Message Bubble */}
                <div
                  className={`max-w-[90%] rounded-2xl px-3.5 py-2.5 text-xs leading-relaxed whitespace-pre-wrap shadow-2xs ${
                    isUser
                      ? 'bg-slate-900 dark:bg-[#FF6B2C] text-white rounded-tr-sm'
                      : turn.isError
                      ? 'bg-red-50 dark:bg-red-950/50 text-red-700 dark:text-red-300 border border-red-200 dark:border-red-800 rounded-tl-sm'
                      : 'bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-100 border border-slate-200/80 dark:border-slate-800 rounded-tl-sm'
                  }`}
                >
                  {turn.isError && (
                    <div className="flex items-center gap-1.5 font-bold mb-1">
                      <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                      <span>暂时无法回复</span>
                    </div>
                  )}
                  {turn.isStreaming && !turn.content ? (
                    <div className="flex items-center gap-2 text-slate-500 dark:text-slate-400">
                      <Loader2 className="w-3.5 h-3.5 animate-spin text-[#FF6B2C] shrink-0" />
                      <span>{turn.statusText || '正在思考...'}</span>
                    </div>
                  ) : (
                    turn.content
                  )}
                </div>

                {/* Expandable Campus Guide References */}
                {!isUser && turn.ragSources && turn.ragSources.length > 0 && (
                  <div className="w-[92%] space-y-1.5">
                    <div className="text-[10px] font-bold text-emerald-700 dark:text-emerald-400 px-1 flex items-center gap-1">
                      <BookOpen className="w-3 h-3" />
                      <span>参考指南</span>
                    </div>
                    {turn.ragSources.map((src) => {
                      const key = `${turn.id}_rag_${src.id}`;
                      const expanded = Boolean(expandedRagIds[key]);
                      return (
                        <div
                          key={key}
                          className="rounded-2xl bg-emerald-50/75 dark:bg-emerald-950/35 border border-emerald-200/80 dark:border-emerald-800/70 p-2.5 text-[11px]"
                        >
                          <button
                            type="button"
                            onClick={() =>
                              setExpandedRagIds((prev) => ({ ...prev, [key]: !prev[key] }))
                            }
                            className="w-full flex items-center justify-between gap-2 text-left cursor-pointer"
                          >
                            <div className="min-w-0">
                              <div className="font-bold text-emerald-950 dark:text-emerald-200">
                                {src.title}
                              </div>
                              <div className="text-[10px] text-emerald-700/90 dark:text-emerald-400 mt-0.5">
                                {src.category} · {src.source}
                              </div>
                            </div>
                            <ChevronRight
                              className={`w-4 h-4 text-emerald-600 shrink-0 transition-transform ${
                                expanded ? 'rotate-90' : ''
                              }`}
                            />
                          </button>
                          {expanded && (
                            <p className="mt-2 pt-2 text-[11px] text-slate-700 dark:text-slate-300 border-t border-emerald-200/60 dark:border-emerald-800/60 leading-relaxed">
                              {src.content}
                            </p>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}

                {/* Recommended Clickable Item Cards */}
                {!isUser && turn.recommendedItems && turn.recommendedItems.length > 0 && (
                  <div className="w-[92%] space-y-1.5">
                    <div className="text-[10px] font-bold text-slate-500 dark:text-slate-400 px-1">
                      相关线索 ({turn.recommendedItems.length})
                    </div>
                    {turn.recommendedItems.slice(0, 3).map((it) => (
                      <button
                        key={`${turn.id}_item_${it.id}`}
                        type="button"
                        onClick={() => {
                          onClose();
                          onOpenItemDetail(it);
                        }}
                        className="w-full p-2 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 hover:border-[#FF6B2C] flex items-center gap-2.5 text-left cursor-pointer transition-all shadow-2xs"
                      >
                        <ResilientItemImage
                          src={it.imageUrl}
                          alt={it.title}
                          category={it.campusCategory}
                          className="w-12 h-12 rounded-xl object-cover shrink-0"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span
                              className={`px-1.5 py-0.5 rounded text-[9px] font-bold text-white shrink-0 ${
                                it.type === 'lost' ? 'bg-[#FF5000]' : 'bg-[#0066CC]'
                              }`}
                            >
                              {it.type === 'lost' ? '失物' : '拾物'}
                            </span>
                            <span className="text-xs font-bold text-slate-900 dark:text-white truncate">
                              {it.title}
                            </span>
                          </div>
                          <div className="text-[10px] text-slate-500 dark:text-slate-400 flex items-center gap-1 mt-0.5 truncate">
                            <MapPin className="w-3 h-3 shrink-0" />
                            <span className="truncate">{it.location}</span>
                          </div>
                        </div>
                        <ChevronRight className="w-4 h-4 text-slate-400 shrink-0" />
                      </button>
                    ))}
                  </div>
                )}

                {/* Structured Publish Draft Card + Autofill Button */}
                {!isUser && turn.publishDraft && (
                  <div className="w-[92%] p-3 rounded-2xl bg-orange-50/80 dark:bg-orange-950/40 border border-orange-200 dark:border-orange-800 space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11px] font-black text-orange-950 dark:text-orange-200 flex items-center gap-1">
                        <Sparkles className="w-3.5 h-3.5 text-[#FF5000]" />
                        <span>
                          {turn.publishDraft.type === 'lost' ? '寻物草稿已整理' : '招领草稿已整理'}
                        </span>
                      </span>
                      <span className="px-2 py-0.5 rounded-lg bg-white/80 dark:bg-slate-800 text-[10px] font-bold text-slate-700 dark:text-slate-200 shrink-0">
                        {turn.publishDraft.campusCategory}
                      </span>
                    </div>
                    <div className="text-xs font-bold text-slate-900 dark:text-white">
                      {turn.publishDraft.title}
                    </div>
                    <div className="text-[11px] text-slate-600 dark:text-slate-300 line-clamp-2">
                      {turn.publishDraft.description}
                    </div>
                    <div className="flex flex-wrap gap-1.5 text-[10px] text-slate-600 dark:text-slate-300">
                      <span className="px-2 py-0.5 rounded-md bg-white dark:bg-slate-800">
                        {turn.publishDraft.locationArea}
                        {turn.publishDraft.locationDetail
                          ? ` · ${turn.publishDraft.locationDetail}`
                          : ''}
                      </span>
                      {turn.publishDraft.color && (
                        <span className="px-2 py-0.5 rounded-md bg-white dark:bg-slate-800">
                          颜色：{turn.publishDraft.color}
                        </span>
                      )}
                      {turn.publishDraft.type === 'lost' &&
                        (turn.publishDraft.rewardAmount || 0) > 0 && (
                          <span className="px-2 py-0.5 rounded-md bg-orange-100 dark:bg-orange-900/60 text-[#FF5000] dark:text-orange-300 font-bold">
                            悬赏 ¥{turn.publishDraft.rewardAmount}
                          </span>
                        )}
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        onApplyPublishDraft(turn.publishDraft!);
                        onClose();
                      }}
                      className="w-full py-2.5 rounded-xl bg-[#FF6B2C] hover:bg-[#E85A1E] text-white text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer shadow-xs transition-colors"
                    >
                      <FilePlus2 className="w-3.5 h-3.5" />
                      <span>填入发布页</span>
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {/* Quick Prompt Chips */}
        <div className="px-3.5 py-2 bg-white/80 dark:bg-slate-900/80 border-t border-slate-200/70 dark:border-slate-800 flex items-center gap-1.5 overflow-x-auto no-scrollbar shrink-0">
          {QUICK_PROMPTS.map((qp) => (
            <button
              key={qp.label}
              type="button"
              disabled={sending}
              onClick={() => sendMessage(qp.text)}
              className="px-2.5 py-1.5 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-orange-50 dark:hover:bg-slate-700 border border-slate-200/70 dark:border-slate-700 text-[11px] font-semibold text-slate-700 dark:text-slate-200 whitespace-nowrap flex items-center gap-1 cursor-pointer shrink-0 disabled:opacity-50 transition-colors"
            >
              <span className="text-[9px] px-1 py-0.5 rounded bg-[#FF6B2C]/15 text-[#FF5000] font-bold">
                {qp.badge}
              </span>
              <span>{qp.label}</span>
            </button>
          ))}
        </div>

        {/* Input Form */}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            sendMessage();
          }}
          className="p-3 bg-white dark:bg-slate-900 border-t border-slate-200/80 dark:border-slate-800 flex items-center gap-2 shrink-0"
        >
          <input
            type="text"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder="输入你想找的物品或问题..."
            className="flex-1 px-3.5 py-2.5 rounded-2xl bg-slate-100 dark:bg-slate-800 dark:text-white text-xs focus:outline-none focus:ring-2 focus:ring-[#FF6B2C]/40"
          />
          <button
            type="submit"
            disabled={sending || !input.trim()}
            aria-label="发送消息"
            className="w-10 h-10 rounded-2xl bg-[#FF6B2C] hover:bg-[#E85A1E] text-white flex items-center justify-center shrink-0 cursor-pointer disabled:opacity-50 shadow-xs transition-colors"
          >
            <Send className="w-4 h-4" />
          </button>
        </form>
      </div>
    </div>
  );
};
