# 智寻校园（Smart Campus Lost & Found）

面向高校校园场景的全栈智能失物招领与多模态图像匹配平台。系统集成多模态视觉目标检测、3072 维图像向量缓存复用、三路召回与七维可解释评分引擎、混合 RAG 智能寻物助手，以及“同学自主约定当面交接 + 可选服务中心代管领取”的双模式防冒领核销闭环，支持部署于 Google Cloud Run 与 Cloud Firestore。

## 核心特性

### 1. 多模态视觉识别与向量缓存复用
- **零样本目标检测与属性抽取**：上传物品实拍图后，服务端调用 Google Gemini 多模态视觉大模型自动检测物体位置（归一化 `[0, 1000]` 边界框）、原始类别、主色调、品牌线索与中文外观摘要，并在预览图上叠加检测框展示。
- **校园标准分类映射与人工纠错**：通过可配置映射表将模型类别归一化至 7 大校园标准分类（数码电子、证件卡类、水杯雨伞、箱包服饰、图书文具、钥匙配饰、运动生活）；置信度低于 `0.45` 时自动归为 `unknown` 提示人工覆写。
- **SHA-256 确定性向量缓存**：使用 `gemini-embedding-2` 将实拍图编码为 3072 维 L2 归一化语义向量，以 `emb_${sha256}_${modelVersion}` 作为确定性主键持久化至 Firestore `image_embeddings` 集合，重复图片直接命中缓存复用。

### 2. 三路召回与七维可解释匹配引擎
- **三路并集召回**：面向有效相反类型帖子执行“类别同族召回 ∪ 文本语义关键词召回 ∪ 无约束视觉向量 Top-K 召回（扫描上限 100，相似度阈值 ≥ 35%）”，避免因单路分类偏差导致的漏召回。
- **七维规则重排**：综合物品类别（0.22）、关键词与品牌（0.19）、校园位置（0.16）、时间逻辑（0.15）、颜色特征（0.14）、成色状态（0.08）、物品数量（0.06）七个维度，与视觉余弦相似度按以下公式融合：

```text
totalScore = clamp(0.68 * ruleScore7D + 0.32 * imageSimilarity - conflictPenalty, 0, 100)
```

- **强冲突惩罚与可解释输出**：自动识别品牌/发卡机构互斥（-28）、时间倒挂超 12 小时（-25）、纸质笔记本与笔记本电脑属性冲突（-24）、主色调互斥（-22）、跨族类别冲突（-18）等强矛盾，并在前端卡片展示分项得分与中文冲突原因，支持用户确认或排除误配。

### 3. 同学自主交接 + 可选服务中心代管双模式闭环
- **免管理员瓶颈的自主交付**：匹配到目标物品后，双方可直接点击“私信商量交付”沟通细节；提交认领或归还线索时默认采用**双方自行约定当面交接**模式，由对方同学（帖子发布人）直接核对特征并确认，无需等待管理员审批。
- **可选服务中心代管领取**：如双方上课时间错开或不便当面碰面，提交时或待交接阶段均可一键切换为**放服务中心找老师领取**（行政楼 105 室失物招领中心 · 苏老师），拾主寄存后失主凭码前往服务台领取。
- **单向交接码防冒领与悬赏结算**：确认进入交接后，6 位数字交接码与专属 SVG 二维码**仅向失主展示**；拾主或值班老师当面查验实物无误后输入交接码完成核销，系统自动更新状态为已归还、将悬赏金结算入拾主校园钱包，并开放双方信用互评。

### 4. 混合 RAG 与多工具智能寻物助手
- **混合检索**：结合基于字符 N-Gram（1~3 阶、平滑 IDF + 次线性词频）的 TF-IDF 校园规章知识库检索（10 篇服务网点、挂失补办、交接与悬赏指南）与 `gemini-embedding-2` 跨模态文搜图检索。
- **6 工具原生函数调用**：支持自主调用 `retrieve_campus_knowledge`、`search_campus_items`、`match_item_description`、`draft_publish_form`、`get_user_status`、`get_campus_stats`，并支持生成结构化发布草稿一键回填表单。

### 5. 多方式安全认证与访客权限分级
- **访客分级浏览**：未登录状态可浏览信息大厅与公开物品详情；访问“消息”、“发布”、“我的”页面或发起认领、私信时触发登录拦截，关闭登录弹窗仍维持访客态，不泄露历史用户数据。
- **三种真实登录方式**：
  1. **账号密码登录**：支持学号、姓名、邮箱、手机号识别，服务端基于独立随机盐 `scrypt` 哈希与恒定时间比对校验，连续 5 次输错锁定 60 秒（HTTP 429）。
  2. **真实邮箱验证码登录**：使用 `crypto.randomInt` 生成 6 位随机码，服务端仅存加盐哈希（10 分钟有效、最多尝试 5 次），经 `nodemailer` 通过加密 SMTP 投递真实邮件。
  3. **Google OAuth 登录**：集成 Firebase Authentication 弹窗登录与白名单邮箱规范身份归并。

---

## 技术栈

| 分层 | 核心技术 |
| :--- | :--- |
| 前端界面 | React 19、TypeScript、Vite 8、Tailwind CSS v4、lucide-react、motion |
| 后端服务 | Node.js、Express 4、tsx、Nodemailer（SMTP） |
| 云端数据库与认证 | Google Cloud Firestore（9 个业务集合 + 声明式安全规则）、Firebase Authentication |
| 多模态 AI 与检索 | Google `@google/genai` SDK、Gemini 多模态视觉与推理模型、`gemini-embedding-2`（3072D）、TF-IDF 混合 RAG |
| 安全与代码检查 | `crypto.scryptSync`、`@firebase/eslint-plugin-security-rules`、ESLint、TypeScript (`tsc --noEmit`) |

---

## 项目目录结构

```text
.
├── server.ts                            # Express 全栈入口、REST API 路由与确定性云端初始化
├── server/
│   ├── authStore.ts                     # scrypt 密码校验、错误锁定与 SMTP 邮箱验证码服务
│   ├── ragService.ts                    # TF-IDF 校园知识库检索 + 跨模态文搜图向量检索
│   ├── agentService.ts                  # Gemini 6 工具 Function Calling 智能寻物助手编排
│   └── data/
│       └── campus_knowledge_base.json   # 校园失物招领规章制度与服务网点知识库（10 篇）
├── src/
│   ├── App.tsx                          # 主应用壳层、信息大厅、物品详情与访客拦截路由
│   ├── types/models.ts                  # 统一领域模型、分类映射表与默认匹配权重配置
│   ├── data/
│   │   ├── seedData.ts                  # 校园演示账号、示范失物招领数据与初始消息
│   │   └── evaluationDatasets.ts        # 标准集、对照集与盲测集匹配评测数据
│   ├── lib/firebase.ts                  # Firebase SDK 初始化、连通性检查与结构化错误处理
│   ├── services/
│   │   ├── firestoreService.ts          # Firestore 读写、认领/交接核销、悬赏结算与审计日志
│   │   ├── matchingEngine.ts            # 三路召回、七维可解释评分与强冲突惩罚引擎
│   │   └── evaluationRunner.ts          # 三策略匹配准确率/召回率/延迟在线评测器
│   └── components/
│       ├── AuthModal.tsx                # 密码 / 邮箱验证码 / Google 多方式登录弹窗
│       ├── SmartMatchWizardView.tsx     # 拍照识别（目标框叠加）与分步发布向导
│       ├── ClaimsAndMessagesView.tsx    # 认领进度、自主交接/服务中心切换与 6 位码核销
│       ├── MessagesCenterView.tsx       # 站内私信、匹配通知与认领进度消息中心
│       ├── ProfileCenterView.tsx        # 个人资料、发帖管理、校园钱包与信用互评
│       ├── PublicUserProfileModal.tsx   # 同学公开主页与历史好评展示
│       ├── AiAgentDrawer.tsx            # 悬浮 AI 寻物小助手抽屉与草稿回填卡片
│       └── QrCodeSvg.tsx                # 6 位交接码 SVG 二维码与容错图片组件
├── firebase-blueprint.json              # Firestore 9 大集合实体 Schema 蓝图
├── firestore.rules                      # 声明式最小权限 Firestore 安全规则
├── .env.example                         # 环境变量配置模板
└── package.json                         # 依赖与构建启动脚本
```

---

## 数据库集合说明（Cloud Firestore）

- `users`：校园师生与管理员档案、校园钱包余额/流水与信用互评记录
- `items`：失物求助与拾物招领帖子、视觉检测边界框、置信度与流转状态
- `image_embeddings`：基于 SHA-256 与模型版本号缓存的 3072 维多模态图像向量
- `recognition_tasks`：异步视觉识别任务状态、重试次数、缓存命中与耗时观测
- `matches`：确定性失物-拾物配对记录、七维分项得分、召回来源与冲突说明
- `match_feedback`：用户对匹配结果的确认、排除、恢复及分类纠错反馈
- `claims`：认领/归还核验记录、交付模式（`self_handover` / `service_center`）、6 位交接码与悬赏结算标记
- `messages`：失主、拾主与服务中心之间的一对一站内沟通消息
- `audit_logs`：发帖、确认、交接方式变更、核销与系统初始化操作审计台账

---

## 核心 API 接口

| 方法 | 路径 | 说明 |
| :--- | :--- | :--- |
| `GET` | `/api/health` | 服务健康检查与模型运行状态 |
| `POST` | `/api/auth/password-login` | 学号/姓名/邮箱/手机号密码登录（含锁定防护） |
| `GET` / `POST` | `/api/auth/email-status`、`/api/auth/email-code`、`/api/auth/email-login` | SMTP 发码状态查询、真实邮件发码与验证码登录 |
| `POST` | `/api/seed` | 确定性初始化示范数据并复用已有 3072 维向量缓存 |
| `POST` | `/api/tasks/recognize` | 执行视觉目标检测、属性提取与图像向量编码 |
| `POST` | `/api/embeddings/encode` | 生成或命中缓存返回单图 3072 维 L2 归一化向量 |
| `POST` | `/api/matches/explain` | 生成指定候选配对的自然语言可解释说明 |
| `POST` | `/api/eval/run` | 运行三策略对比基准评测并返回 Precision / Recall / F1 / Recall@K |
| `GET` / `POST` | `/api/rag/documents`、`/api/rag/query` | 查询校园知识库文档与执行混合 RAG 检索 |
| `GET` / `POST` | `/api/agent/status`、`/api/agent/chat` | 智能寻物助手状态查询与多工具函数调用对话 |

---

## 快速开始与部署

### 1. 环境准备
- Node.js 20+
- 已开通 Cloud Firestore 与 Firebase Authentication 的 Google Cloud / Firebase 项目
- Google Gemini API Key（配置于服务端环境变量 `GEMINI_API_KEY`）
- 可选：SMTP 邮件服务凭据（配置 `SMTP_HOST`、`SMTP_PORT`、`SMTP_USER`、`SMTP_PASS` 以启用真实邮箱验证码）

### 2. 配置环境变量
复制 `.env.example` 为 `.env` 并填入对应运行环境变量（生产环境请通过云端 Secrets 注入，切勿提交真实密钥至代码仓库）：

```bash
cp .env.example .env
```

### 3. 安装依赖与本地启动
```bash
npm install
npm run dev
```

服务默认监听 `http://localhost:3000`（开发环境通过 Express 挂载 Vite 中间件实现同源热运行）。

### 4. 类型检查、安全规则检查与生产构建
```bash
# TypeScript 静态类型检查
npm run lint

# Firestore 安全规则静态审计
npx eslint firestore.rules

# 构建前端静态资源
npm run build

# 启动生产服务（监听端口 3000）
npm run start
```

### 5. 云端部署说明（Google Cloud Run）
1. 部署更新后的 `firestore.rules` 至目标 Firestore 数据库实例。
2. 在 Google Cloud Run 服务环境变量/Secrets 中配置 `GEMINI_API_KEY` 以及可选的 `SMTP_*` 邮件凭据。
3. 执行 `npm run build` 后通过 `npm run start` 启动同源 Express 服务对外提供 HTTPS 访问。

---

## 演示角色说明

系统内置 1 个失物招领中心值班老师账号与 3 个 24 智能 1 班学生演示账号，支持使用学工号、姓名、手机号或绑定邮箱登录体验完整业务闭环（服务端仅保存加盐 `scrypt` 凭据哈希）：

| 角色 | 姓名 | 学工号 | 所属单位/班级 | 说明 |
| :--- | :--- | :--- | :--- | :--- |
| 管理员 | 苏老师 | `T2019008` | 校团委失物招领中心（行政楼 105 室） | 服务中心代管领取、协助核验与核销 |
| 学生 | 何光远 | `2024900330` | 智能科学与技术学院 · 24 智能 1 班 | 可体验拾主确认、自主交接与核销 |
| 学生 | 杨晨富 | `2024900348` | 智能科学与技术学院 · 24 智能 1 班 | 可体验失物认领、出示 6 位交接码与互评 |
| 学生 | 刘芮承 | `2024900341` | 智能科学与技术学院 · 24 智能 1 班 | 可体验拍照发布、多模态匹配与私信沟通 |
