# CMS 插件協定

> **已遷移。** 本協定現於 [worker-cms-protocol](https://github.com/LionRockJS/worker-cms-protocol/blob/main/zh-hant/plugin-protocol.md) 維護（[線上閱讀](https://lionrockjs.github.io/worker-cms-protocol/zh-hant/plugin-protocol.html)）。請在該處修改。此副本保留，供本儲存庫的測試及工具使用。

**版本：** 1（草案）
**狀態：** 待發表草案
**原文：** [英文版](../plugin-protocol.md)。如兩個版本有歧異，以英文版為準。
**參考主機：** Worker CMS（本儲存庫）
**參考插件 SDK：** `@lionrockjs/worker-cms-plugin`

本文件規定內容管理系統（稱為「主機」）與獨立部署的擴充程式（稱為「插件」）如何經 HTTPS 互相發現、驗證身分及呼叫。本文件的寫法，讓開發者毋須閱讀參考實作，也能建立任何一方：可執行現有插件的新 CMS，或可在任何符合規定的 CMS 上執行的新插件。雙方共用的內容模型載於配套文件 [CMS 核心協定](cms-core-protocol.md)。媒體、搜尋、點數及其他選用功能載於 [CMS 功能協定](cms-features-protocol.md)。

## 目錄

1. [慣例](#1-慣例)
2. [架構](#2-架構)
3. [符合性](#3-符合性)
4. [傳輸與身分驗證](#4-傳輸與身分驗證)
5. [Manifest](#5-manifest)
6. [註冊、身分與批准](#6-註冊身分與批准)
7. [租戶登記](#7-租戶登記)
8. [內容模型](#8-內容模型)
9. [主機 API：核心](#9-主機-api核心)
10. [主機 API：選用模組](#10-主機-api選用模組)
11. [生命週期 hook](#11-生命週期-hook)
12. [發佈目標](#12-發佈目標)
13. [後台介面](#13-後台介面)
14. [編輯、建立及閱讀檢視](#14-編輯建立及閱讀檢視)
15. [錯誤、限制及重試](#15-錯誤限制及重試)
16. [版本與擴充](#16-版本與擴充)
17. [安全考慮](#17-安全考慮)
18. [附錄 A：最小插件](#附錄-a最小插件)
19. [附錄 B：實作檢查清單](#附錄-b實作檢查清單)
20. [附錄 C：參考主機說明](#附錄-c參考主機說明)

---

## 1. 慣例

本文件以粗體標示規範用語：**必須**（MUST）、**不得**（MUST NOT）、**必需**（REQUIRED）、**應**（SHOULD）、**不應**（SHOULD NOT）、**建議**（RECOMMENDED）、**可**（MAY）及**選用**（OPTIONAL）。只有以粗體出現時，這些用語才按 RFC 2119 及 RFC 8174 對相應英文大寫用語的定義解釋。

- JSON 主體採用 UTF-8，並以 `content-type: application/json` 傳送。
- 正規表達式採用 ECMAScript 語法。
- 標頭名稱不分大小寫，本文以小寫表示。
- `KiB` 及 `MiB` 是 1024 的次方。
- 結構中欄位名稱後的 `?` 表示該欄位為選用。
- 回應中的時間戳是不透明的文字，在同一主機內按時間先後排序。使用者**不應**假設某一種確切格式。

| 用語 | 意思 |
| --- | --- |
| 主機（host） | 即 CMS。擁有內容、使用者、權限及批准。 |
| 插件（plugin） | 擴充主機功能的獨立 HTTPS 服務。 |
| 租戶（tenant） | 為多個主機服務的插件眼中的其中一個主機。 |
| 租戶 id | 主機的正規 origin，例如 `https://cms.example.com`。 |
| 配對密鑰（pairwise secret） | 只屬於某一對（主機、插件）的共用密鑰。 |
| 頁面（page） | 內容的單位。每個頁面都有「頁面類型」。 |
| Lect | 頁面的結構化內容，是一個 JSON 物件，見 8.2。 |
| Blueprint | 頁面類型的欄位宣告。 |
| 自有類型（owned type） | 在插件自己的 blueprint 中宣告的頁面類型。 |
| 委託類型（delegated type） | 屬於他方，而插件要求讀取或寫入的頁面類型。 |
| 管理員（admin） | 可在主機上管理插件的人。 |

## 2. 架構

```
              GET  /__plugin/manifest            (public)
              POST /__plugin/hooks/*             (secret)
  +--------+  POST /__plugin/publish/*           (secret)   +----------+
  |        |  ANY  /__plugin/admin/*             (secret)   |          |
  |  HOST  | ------------------------------------------->   |  PLUGIN  |
  |        |                                                |          |
  |        | <-------------------------------------------   |          |
  +--------+  ANY  /__cms/*                      (secret)   +----------+
```

- 主機在保留的路徑前綴 `/__plugin` 之下呼叫插件。
- 插件在保留的路徑前綴 `/__cms` 之下呼叫主機。
- 插件的靜態資源由插件的 `/assets/` 提供。
- 瀏覽器只與主機溝通。主機代理插件的頁面，因此插件永遠不會收到主機的 cookie。

插件的 manifest 是對存取權的**請求**。批准甚麼由主機的管理員決定。宣告某項目永遠不等於獲得批准。

## 3. 符合性

一個實作符合 **Core**，以及任意一組選用模組。

| 模組 | 主機提供 | 插件提供 | 章節 |
| --- | --- | --- | --- |
| **Core** | 註冊、批准、身分驗證、頁面及標籤 API | Manifest、密鑰檢查 | 4, 5, 6, 8, 9, 15 |
| Enrollment | 發出票據及領取端點 | 登記及撤銷端點 | 7 |
| Hooks | 事件傳送 | Hook 端點 | 11 |
| Publishing | 向各目標發佈、發佈 API | 發佈端點 | 12, 10.1 |
| Admin UI | 後台代理、導覽、消毒、共用頁面及資源 | 後台路由及範本 | 13 |
| Editor views | 委託的編輯、建立及閱讀檢視 | 檢視端點 | 14 |
| State | 鍵值 API | 無 | 10.2 |
| Sequences | 計數器 API | 無 | 10.3 |
| Files | 檔案 API | 無 | 10.4 |
| Limits | 配額執行及 API | 無 | 10.5 |
| Credits | 定價、收費及 API | 無 | 10.6 |
| Audit and holds | 審計及保留 API | 無 | 10.7 |

規則：

- 沒有某個選用模組的主機，**必須**以 `404` 回應該模組的路由。它仍**必須**接受宣告了該模組欄位的 manifest，並忽略這些欄位。
- 插件**必須**把選用模組集合路由的 `404` 視為「不支援」，並降級運作，或清楚回報缺少的模組。
- 插件**必須**只宣告它已實作的功能。
- 主機在 `GET /__cms/protocol` 說明它有哪些模組，見 16.2。

## 4. 傳輸與身分驗證

### 4.1 網址

- 所有呼叫**必須**使用 HTTPS。主機**可**容許以 `http://localhost` 作開發之用。
- 插件的基本網址由管理員註冊。主機**必須**拒絕解析至 loopback、私有、link-local 或其他內部位址的網址，除非其營運者已明確容許該網址。它**應**在註冊時檢查，並在每次呼叫時再次檢查。
- 主機呼叫插件時**不得**跟隨重新導向，插件呼叫主機時亦**不得**跟隨重新導向。兩者都帶有配對密鑰，重新導向會把它交給另一個 origin。
- 主機**應**為插件呼叫設定逾時。**建議**為 15 秒。
- 插件**必須**以主機的正規 origin 呼叫主機。對任何其他 origin 上的請求，主機**可**回應 `308`（GET、HEAD）或 `404`（所有其他方法）。

### 4.2 配對密鑰

每一對（主機、插件）都有自己的密鑰。它在 `x-plugin-secret` 標頭中為兩個方向驗證身分。

- 密鑰**必須**至少有 32 個字元，並來自密碼學安全的來源。
- 雙方**必須**以固定時間比較密鑰，並且**必須**在解析任何其他受信任標頭或執行任何工作之前進行。
- 任何一方都不可把它寫入日誌、放入網址或在回應中送出，唯一例外是登記時的領取步驟（第 7 節）。
- 密鑰**不得**再用於簽署公開連結或 token。這些用途應使用另一條金鑰。

### 4.3 主機對插件的請求

| 標頭 | 傳送於 | 值 |
| --- | --- | --- |
| `x-plugin-secret` | 每次經驗證的呼叫 | 配對密鑰 |
| `x-cms-tenant` | 每次經驗證的呼叫 | 租戶 id。只有主機沒有設定正規 origin 時才會略去 |
| `x-cms-user` | 後台及檢視呼叫 | JSON，見 4.4 |
| `x-cms-ui-locale` | 後台呼叫 | 後台介面的語系代碼 |
| `x-cms-operation-id` | Hook、發佈呼叫及重新送出的工作 | 冪等鍵。同一操作重試時保持相同的 id |
| `x-cms-background-job` | 重新送出的後台工作 | 沒有人在等待回應時為 `1` |

插件**必須**從**同一份**已儲存的記錄得出租戶及密鑰：先查找 `x-cms-tenant`，再把所給的密鑰與該記錄的密鑰比較。它**必須**從該記錄取得主機的網址，**不得**接受請求輸入中的主機網址。

如沒有 `x-cms-tenant`，插件只有在恰好設定了一個租戶時才**可**接受該呼叫。

檢查失敗**必須**回應 `403`。沒有設定任何租戶的插件**應**回應 `500`。

以下插件路由是公開的，**不得**要求密鑰：

- `GET /__plugin/manifest`
- `GET /__plugin/views/*`
- `GET /assets/*`
- `POST /__plugin/tenants/enroll`（以其票據驗證）

所有其他 `/__plugin/*` 路由**必須**要求密鑰。

### 4.4 `x-cms-user` 物件

```json
{
  "id": 42,
  "email": "***",
  "name": "***",
  "role": "editor,moderator",
  "permissions": ["events:edit"],
  "pii_reveal": false,
  "acting_token": "opaque-string"
}
```

| 欄位 | 意思 |
| --- | --- |
| `id` | 固定不變的使用者 id，為數字或文字。以它識別身分 |
| `email`、`name` | 顯示用的值。主機**可**把它們遮蔽為 `***`，因此插件**不得**依賴它們。需要電郵地址的插件要另行請求，見 8.9 |
| `role` | 以逗號分隔的角色名稱。每個主機都有 `admin`、`editor`、`moderator` 及 `viewer`，見核心協定[第 11.2 節](cms-core-protocol.md#112-角色) |
| `permissions` | 只包括**此插件**所宣告而該使用者擁有的權限 |
| `pii_reveal` | 使用者可否在主機上看到受保護的欄位。它本身不給予插件任何權利，見 8.8 |
| `acting_token` | **選用**。證明此使用者的請求，見 4.6 |

插件**必須**在檢查密鑰之後才信任此標頭，並**必須**根據 `permissions` 執行自己的權限檢查。主機授權的是進入插件，而非插件內的每個動作。

### 4.5 插件對主機的請求

| 標頭 | 是否必要 | 值 |
| --- | --- | --- |
| `x-plugin-id` | 是 | Manifest 的 `id` |
| `x-plugin-secret` | 是 | 配對密鑰 |
| `x-acting-user-token` | 否 | 正在處理的請求中的 `acting_token` |
| `x-acting-user-id` | 否 | 使用者 id。未經核實的聲稱，見 4.6 |
| `x-mask-style` | 否 | `partial` 要求以部分遮蔽取代 `***`，見 8.5 |

身分驗證失敗：

| 狀態碼 | `error` | 原因 |
| --- | --- | --- |
| 400 | `missing_plugin_id` | 沒有 `x-plugin-id` |
| 403 | `unknown_plugin` | 未註冊、已停用或無法使用 |
| 403 | `forbidden` | 密鑰錯誤 |
| 503 | `plugin_api_unavailable` | 主機沒有此插件的密鑰 |

主機 API 的路由**不得**使用 cookie。

### 4.6 代使用者行事

當插件因已登入使用者的要求而呼叫主機時，**應**把該使用者的 `acting_token` 以 `x-acting-user-token` 送回。主機因此可以有憑據地把變更歸於某人、決定搜尋可配對甚麼（8.6），以及向該使用者收費（10.6）。

- 該 token 是不透明的。插件**不得**解析、儲存或把它寫入日誌。
- 主機**必須**把 token 與租戶、插件、使用者及短暫的有效期綁定。**建議**為 15 分鐘。它**應**把 token 與工作階段綁定，並再次檢查使用者是否仍然啟用。
- 單獨的 `x-acting-user-id` 只是插件自己的聲稱。主機**必須**把它記錄為未經核實，並**可**拒絕它。主機**不得**憑此聲稱向任何人收費。
- 插件交給自己的佇列或背景工作、但在 token 有效期內完成的工作，可以附上該 token。**不得**把它儲存留待日後使用。
- 排程及公開流程沒有行事使用者。插件**不得**虛構一個。

| 狀態碼 | `error` | 原因 |
| --- | --- | --- |
| 401 | `invalid_acting_token` | 已過期、格式錯誤，或與其他對象綁定 |
| 400 | `acting_user_conflict` | Token 與 `x-acting-user-id` 不一致 |
| 401 | `acting_token_required` | 主機需要此使用者的證明 |

## 5. Manifest

`GET /__plugin/manifest` 回傳一個 JSON 物件。它**必須**公開，**必須**不含任何密鑰，並且**必須**不超過 256 KiB。主機**應**短暫快取它（**建議**為 60 秒）。

```json
{
  "id": "events",
  "name": "Events",
  "version": "1.4.0",
  "protocolVersion": 1,
  "trustLevel": "trusted-ui",
  "autoTenant": true,
  "hooks": ["publish", "delete"],
  "nav": [{ "label": "Events", "href": "list", "permissions": ["events:view"] }],
  "permissions": [
    { "value": "events:view", "label": "View events" },
    { "value": "events:edit", "label": "Edit events" }
  ],
  "contentTypes": {
    "blueprint": {
      "event": ["name", "@date", "*venue", { "speakers": ["@email", "name"] }]
    },
    "readTypes": ["contact"]
  }
}
```

主機**必須**忽略它不認識的欄位。

### 5.1 身分欄位

| 欄位 | 類型 | 規則 |
| --- | --- | --- |
| `id` | string | **必需**。`^[a-z][a-z0-9-]{0,63}$`。永久不變 |
| `name` | string | **必需**。1 至 200 個字元 |
| `version` | string | **必需**。1 至 100 個字元。**建議**採用 SemVer |
| `protocolVersion` | integer | **選用**，但**建議**提供。插件所用的協定版本，預設為 1，見 16.1 |
| `workerVersion` | string 或 `{ id, tag?, timestamp? }` | **選用**的部署修訂版本，用以更新已快取的檢視及資源。沒有時採用 `version` |

### 5.2 行為欄位

全部為**選用**。

| 欄位 | 類型 | 意思 |
| --- | --- | --- |
| `trustLevel` | string | `server-only`、`sandboxed-ui` 或 `trusted-ui`，見 5.3 |
| `capabilities` | string[] | 需要另行批准的額外能力。已定義的有：`taxonomy:create`、`publish:trigger`、`identity:email`（8.9），以及後接頁面類型的 `lookup:`（8.7）或 `reveal:`（8.8）。`reveal:*` 要求任何類型 |
| `hooks` | string[] | `create`、`submission`、`update`、`publish`、`unpublish`、`delete` 中的任何一個 |
| `publishTarget` | boolean | 接收發佈內容，見第 12 節 |
| `autoPublishTypes` | string[] | 一旦已發佈，主機便在儲存時重新發佈的自有類型 |
| `autoTenant` | boolean | 支援登記，見第 7 節 |
| `tenantVars` | string[] | 管理員可按租戶設定的插件設定名稱，見 5.8 |
| `nav` | object[] | 後台導覽，見 5.4 |
| `permissions` | object[] | 插件權限，見 5.5 |
| `assets` | object[] | 瀏覽器的指令碼及樣式，見 5.6 |
| `fieldTypes` | `{ type }[]` | 編輯器的欄位顯示方式，見 13.6 |
| `editViews`、`newViews`、`readViews` | string[] | 由插件顯示其檢視的頁面類型，見第 14 節 |
| `i18n` | boolean | 插件連同其檢視提供 `locales/<code>.json` |
| `uuids` | boolean | 插件接受載有 `uuid` 的指標，見 9.12 |
| `contentTypes` | object | 內容宣告，見 5.7 |
| `filePrefixes` | string[] | 檔案儲存範圍，見 5.9 |
| `limits` | object[] | 配額，見 10.5 |
| `credits` | object[] | 價格，見 10.6 |
| `portableConfigFields` | string[] | 可安全放入設定匯出檔的插件設定欄位名稱 |

採用 snake_case 的 `trust_level`、`auto_tenant`、`tenant_vars` 及 `worker_version_id` 是舊有別名。主機**應**接受它們。新插件**不應**使用它們。

### 5.3 信任級別

| 級別 | 意思 | **不得**宣告 |
| --- | --- | --- |
| `server-only` | 完全沒有介面 | `nav`、`assets`、`editViews`、`newViews`、`readViews` |
| `sandboxed-ui` | 頁面在隔離的、origin 不透明的框架內執行。頂層請求只限 `GET` 及 `HEAD` | `editViews`、`newViews`、`readViews` |
| `trusted-ui` | 頁面在後台介面之內顯示 | 無 |

`trusted-ui` **必須**經管理員明確授予。在授予之前，主機**必須**把插件當作 `sandboxed-ui`，並忽略 `fieldTypes`、`editViews`、`newViews` 及 `readViews`。沒有 `trustLevel` 的是舊式 manifest，會當作請求 `trusted-ui`。

### 5.4 導覽

```ts
{ label: string, href: string, roles?: string[], permissions?: string[], group?: "settings" }
```

`href` 相對於插件的後台根路徑。`"list"` 會開啟 `/admin/plugins/<id>/list`。如有指明角色或權限，則只向擁有其中之一的使用者顯示該項目。隱藏項目並不是存取控制；插件仍**必須**在路由上檢查權限。

### 5.5 權限

```ts
{ value: string, label: string }
```

`value` **必須**為 `<id>:<suffix>`，其中 `<id>` 是插件的 id，而 `<suffix>` 符合 `^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$`。主機**必須**捨棄不屬於該插件命名空間的條目，並**必須**至少接受首 32 個條目。管理員在主機上把這些權限分配給角色。

### 5.6 資源

```ts
{ path: string, label?: string, editorTypes?: string[] }
```

`path` 位於插件的 origin，例如 `/assets/editor.js`。`editorTypes` 要求在主機原生編輯器中，為這些頁面類型載入該資源。

資源在管理員批准之前**不得**在瀏覽器中執行。批准時，主機記錄其位元組的 SHA-384 雜湊值。如其後位元組有所不同，主機**必須**拒絕提供該資源（`409`），直至再次獲批准。

### 5.7 內容類型

| 欄位 | 類型 | 意思 |
| --- | --- | --- |
| `blueprint` | `{ [type]: Entry[] }` | 此插件擁有的頁面類型，見 8.3 |
| `blocks` | `{ [name]: Entry[] }` | 區塊類型 |
| `blockLists` | `{ [type]: string[] }` | 某頁面類型可用的區塊 |
| `taxonomies` | `{ [slug]: name }` | 標籤組別 |
| `taxonomyLists` | `{ [type]: string[] }` | 某頁面類型可用的分類 |
| `readTypes` | string[] | 要讀取的委託類型。`"*"` 要求全部 |
| `writeTypes` | string[] | 要讀取及寫入的委託類型。`"*"` 要求全部 |
| `publishLect` | `{ [type]: { keep?: string[], drop?: string[] } }` | 要發佈或扣起的欄位 |
| `submissionTypes` | string[] | 由公開網站寫入的自有類型，見下文 |
| `sensitiveFields` | object | 儲存時要保護的欄位，見下文 |

頁面類型的 slug **必須**符合 `^[a-z][a-z0-9_-]{0,63}$`，並且**不得**為 `__proto__`、`prototype` 或 `constructor`。`"*"` 只是一個範圍。它**不得**在請求中用作頁面類型。

`publishLect` 只適用於自有類型。如兩份清單都有，以 `keep` 為準。使用 `keep` 時，`_type` 及 `_pointers` 亦會保留。其他鍵則不會，因此要發佈區塊的類型**必須**列出 `_blocks`。

`submissionTypes` 列出由公開網站直接寫入發佈庫的自有類型，例如表格答案。主機會匯入這些記錄（10.1），並且永不發佈該類型的頁面，見發佈協定[第 11 節](cms-publish-protocol.md#11-提交內容)。該類型會一直是提交內容類型，直至管理員更改為止，即使插件不再宣告它亦然。

`sensitiveFields` 宣告自有類型中的個人或健康資料：

```json
{
  "guest": {
    "publish": "strip",
    "fields": {
      "email": { "class": "pii", "search": "exact", "kind": "email" },
      "id_no": { "class": "spi", "search": "exact", "kind": "id" },
      "visits[*].note": { "class": "phi" }
    }
  }
}
```

| 鍵 | 值 |
| --- | --- |
| `publish` | `strip`（預設）或 `ciphertext` |
| `fields` | 1 至 64 個 lect 路徑，最多四段，其中 `[*]` 表示可重複欄位 |
| `class` | `pii`：個人資料，例如電郵地址。`spi`：敏感個人資料，例如身分證明文件號碼、宗教或銀行帳戶。`phi`：健康資料 |
| `search` | `none`（預設）、`exact`、`ngram` 或 `exact+ngram`。`spi` 及 `phi` 只容許 `none` 及 `exact` |
| `kind` | `text`、`name`、`email`、`phone` 或 `id` |

支援儲存保護的主機**必須**加密這些欄位，**必須**在 API 讀取時遮蔽它們，並且**必須**永不發佈 `spi` 或 `phi`。不支援的主機**必須**拒絕該 manifest 或警告管理員。它**不得**不作聲地忽略該宣告。

`spi` 是在版本 1 首次發表之後加入的。不認識某個類別的主機**必須**拒絕該 manifest，因此插件**應**在其主機支援之後才使用 `spi`，在此之前使用 `phi`。

只有在插件有回應時才能取得 manifest，而插件可隨時更改它。兩種情況都不可令資料外洩，因此主機**必須**為每個自有類型保存自己的一份 `publishLect` 及 `sensitiveFields` 副本：

- 當插件無法連接或已停用，或不再宣告該類型時，主機**必須**採用該副本。
- 如主機沒有某個插件可寫入類型的副本，亦無法判斷該插件是否擁有它，則**必須**拒絕發佈該類型的頁面。
- 新增或收緊的標示即時生效。
- 移除或放寬的標示，在管理員批准之前**不得**生效（6.3）。放寬是指按 `pii`、`spi`、`phi` 的次序，由較後的類別改為較前的類別，或由 `strip` 改為 `ciphertext`。

`publishLect` 的變更毋須批准即可生效。

### 5.8 租戶變數

`tenantVars` 列出最多 64 個不重複的名稱，須符合 `^[A-Z][A-Z0-9_]{0,127}$`。管理員可經 7.4 的路由為每個名稱設定值。沒有值的設定採用插件自己的值。

插件**不得**把自己的值複製到租戶的記錄，亦不可把任何值送回主機。這些值往往是憑證，而進行登記的人將能讀取它們。

以下名稱為保留名稱：`CMS_URL`、`PLUGIN_SECRET`、`SIGN_KEY`、`PUBLIC_BASE_URL`、`CMS_TENANT_ID`、`CMS_TENANT_REF`、`CMS_TENANT_LEGACY`、`TENANTS`。

### 5.9 檔案前綴

最多 32 個不重複的文字，每個最長 1024 位元組，並以 `/` 結尾。每一段**必須**符合 `^[A-Za-z0-9][A-Za-z0-9._-]*$`。

### 5.10 驗證

身分欄位、協定版本、信任級別、blueprint 鍵、敏感欄位、租戶變數或檔案前綴無效，或所宣告的集合屬錯誤的 JSON 類型，都會令整份 manifest 無效。主機**不得**執行 manifest 無效的插件。`permissions`、`limits` 及 `credits` 內格式錯誤的條目會逐一捨棄。

## 6. 註冊、身分與批准

### 6.1 註冊

管理員以基本網址註冊插件。主機取得 manifest，向管理員顯示它所請求的內容，建立配對密鑰，並儲存該註冊。新註冊**應**以停用狀態開始。

### 6.2 身分

Manifest 的 `id` 只是提供該網址的一方的聲稱。主機**必須**：

1. 在首次解析時把該 `id` 與註冊綁定。
2. 只容許每個 `id` 屬於一個註冊。
3. 如插件其後提供不同的 `id`，便把它下線，直至管理員重新批准。重新批准**必須**撤銷先前身分的批准。

### 6.3 批准

以下每一項都是管理員的獨立決定。主機**不得**由其中一項推斷另一項。

| 請求 | 給予 |
| --- | --- |
| `blueprint` 中的自有類型 | 定義、讀取及寫入該類型 |
| `readTypes` 條目 | 讀取該類型 |
| `writeTypes` 條目 | 讀取及寫入該類型 |
| `assets` 條目 | 向瀏覽器提供完全相同的該等位元組 |
| `filePrefixes` 條目 | 獨家使用該前綴及其下的一切 |
| `capabilities` 條目 | 該項能力 |
| `publishTarget`，就一個或所有頁面類型 | 接收該類型的已發佈頁面，見 12.1 |
| `publishTarget`，就聯絡資料 | 接收未遮蔽的電郵地址及電話號碼，見 12.1 |
| `trusted-ui` | 在後台介面之內顯示 |
| 放寬或缺少的 `sensitiveFields` 標示，就一個類型 | 減少對該等欄位的保護，見 5.7 |

- 有效的寫入範圍，是已批准的自有類型加上已批准的 `writeTypes`。有效的讀取範圍再加上已批准的 `readTypes`。
- 批准或宣告任何一項被移除時，存取**必須**停止。
- 插件**不得**重新定義屬於主機或另一插件的類型。
- 兩個插件**不得**持有相同或互相包含的檔案前綴。
- 取消註冊插件時，**必須**移除其批准及已儲存的狀態。這包括按 5.7 保存的規則，因此主機不再限制其頁面類型發佈的內容。其提交內容類型（5.7）則屬例外，會維持不變。
- 對放寬標示的批准，**必須**只涵蓋管理員所看到的宣告。如 manifest 其後有所改變，主機**必須**拒絕該批准。
- 插件**不得**能夠自行提交決定。它的頁面與主機共用 origin，因此其 HTML 中的表單會帶著管理員的工作階段到達，並通過同源檢查。主機**必須**要求證明請求來自它自己的批准頁面，例如與工作階段綁定的 token，並且**不得**把該 token 放在任何顯示插件 HTML 的頁面上。這適用於所有註冊、批准或設定插件的路由。

超出已批准範圍的請求**必須**回應 `403`：

```json
{ "error": "forbidden_page_type", "page_type": "contact", "message": "..." }
```

插件**應**向管理員顯示 `message`，因為解決方法是給予批准，而非更改插件的設定。

## 7. 租戶登記

*模組：Enrollment。* 插件**可**以一次部署為多個主機服務。登記程序把配對密鑰交給插件，毋須由營運者抄寫。沒有此模組的主機及插件則以人手設定。

### 7.1 次序

```
Admin        Host                                  Plugin
  | Connect   |                                      |
  |---------->| create ticket, store only its hash   |
  |           | POST /__plugin/tenants/enroll ------>|
  |           |      { tenant, plugin_id, ticket }   |
  |           |                                      | validate the tenant origin
  |           |<------ POST /__cms/tenant/claim -----|
  |           |        { ticket, plugin_id }         |
  |           | consume ticket                       |
  |           |------- { tenant, cms_url, secret } ->|
  |           |                                      | verify, then store
  |           |<------ 200 { ok: true, ... } --------|
```

插件會自行聯絡所聲稱的 origin，因此謊報自己是哪個主機的呼叫者不會得到任何好處。

### 7.2 `POST /__plugin/tenants/enroll`

不帶任何密鑰。

```json
{
  "tenant": "https://cms.example.com",
  "plugin_id": "events",
  "ticket": "64 lower-case hex characters"
}
```

票據**必須**有 256 位元的熵、只可使用一次、在五分鐘內到期、只以雜湊值形式儲存，並與插件 id 及已註冊的網址綁定。

插件**必須**驗證 `tenant` 是公開的 HTTPS origin，並且**必須**只在其營運者已列出該 origin 時才登記新租戶。如沒有清單，則只有它已持有的租戶可再次登記。它**應**限制請求頻率。它**必須**忽略不認識的成員：較早的草案會傳送 `tenant_vars`。成功時它回應：

```json
{ "ok": true, "tenant": "https://cms.example.com", "ref": "3f2a91c04be7d815", "rotated": false }
```

`ref` 是租戶 id 的 SHA-256 的首 16 個十六進制字元。它可在插件的公開網址中識別租戶，而不透露其 origin。它不是密鑰，亦不授予任何權利。

| 狀態碼 | `error` |
| --- | --- |
| 400 | `bad_request` |
| 403 | `enrollment_rejected` |
| 405 | `method_not_allowed` |
| 409 | `rotation_not_allowed`、`new_tenants_not_allowed`、`tenant_limit_reached` |
| 429 | `rate_limited` |
| 501 | `enrollment_unavailable` |

本節的插件錯誤採用 `{ "ok": false, "error": "..." }` 的形式。

### 7.3 `POST /__cms/tenant/claim`

傳送時附有 `x-plugin-id`，但不帶密鑰。主體最大為 4 KiB。

```json
{ "ticket": "...", "plugin_id": "events" }
```

回應為 `200`，並附有 `cache-control: no-store`：

```json
{
  "tenant": "https://cms.example.com",
  "cms_url": "https://cms.example.com",
  "plugin_id": "events",
  "secret": "..."
}
```

| 狀態碼 | `error` |
| --- | --- |
| 400 | `bad_request` |
| 403 | `unknown_plugin`、`invalid_ticket` |
| 503 | `enrollment_unavailable`、`audit_unavailable` |

主機**必須**以不可分割的方式使用票據，令兩個同時進行的領取不會同時成功。插件在儲存結果之前，**必須**檢查 `tenant` 及 `plugin_id` 與其請求相符、`cms_url` 位於該租戶的 origin，以及 `secret` 至少有 32 個字元。

### 7.4 輪換、撤銷及設定

再次登記會輪換密鑰。插件**必須**保留該租戶的簽署金鑰、公開網址及變數。如插件快取租戶記錄，則在快取期間，舊憑證可能失效，亦可能仍然有效。

`POST /__plugin/tenants/revoke` 需經驗證。它刪除租戶記錄並回應 `{ "ok": true, "tenant": "..." }`；如租戶固定寫在插件自己的設定中，則回應 `409 legacy_tenant`。

`GET` 及 `PUT /__plugin/tenants/config` 為**選用**，並需經驗證。它們讓管理員管理該租戶的變數。變數只可寫入：插件**不得**回傳任何值，主機亦**不得**顯示任何值。

- `GET` 回應 `{ "ok": true, "tenant": "...", "vars": { "NAME": "" }, "configured": ["NAME"] }`。`configured` 列出此租戶已有值的名稱。`vars` 內的每個值均為空白。
- `PUT` 接收 `{ "vars": { "NAME": "value" }, "clear": ["OTHER"] }`。它設定 `vars` 中有值的名稱，並移除 `clear` 中的名稱。空白或 `null` 值不作任何改變，因此儲存表單時毋須重新輸入密鑰。
- 錯誤：400 `invalid_vars`、`invalid_variable`、`invalid_value`；404 `tenant_not_found`；409 或 501 `tenant_config_unavailable`；413 `value_too_large`。

## 8. 內容模型

第 8.1 至 8.4 節由 [CMS 核心協定](cms-core-protocol.md)版本 1 定義。主機**必須**遵從該文件。插件**必須**遵從該文件對頁面、lect、blueprint 及合併的規定。本節其餘部分關於兩者之間的呼叫。

### 8.1 頁面

本文件中的 `Page` 即核心協定[第 4 節](cms-core-protocol.md#4-頁面)的物件。該節亦涵蓋 slug、發佈時段及上層頁面。呼叫如何識別頁面或標籤，載於 9.12。

### 8.2 Lect

頁面的 `lect` 由核心協定[第 5 節](cms-core-protocol.md#5-lect)定義：屬性、多語欄位、指標、可重複欄位及區塊。

插件可能在得知主機使用哪些語言之前便寫入內容。這時它**應**使用每個主機都支援的語言代碼 `mis`。`GET /content-meta`（9.10）會列出各語言。

### 8.3 Blueprint 條目

Blueprint 的條目，以及主機如何據此為新頁面填入初始內容，由核心協定[第 6 節](cms-core-protocol.md#6-blueprint)定義。

新頁面的每個可重複欄位都以一個空項目開始。插件**必須**忽略沒有實際值的項目，並且**不得**以陣列的長度作為有資料的證據。

### 8.4 合併規則

主機按核心協定[第 7 節](cms-core-protocol.md#7-合併)把部分 lect 合併到已儲存的 lect。要加入或移除陣列中的項目，插件**必須**傳送完整的陣列。

### 8.5 已遮蔽的值

主機**可**在 API 回應中遮蔽個人資料。預設的遮蔽是 `***`，沒有插件會誤以為它是值。管理員可讓插件看到某頁面類型的真實值，見 8.8。頁面被遮蔽時，`name` 及 `slug` 亦可能被遮蔽。

向人顯示記錄的插件，可傳送 `x-mask-style: partial` 以便分辨各記錄。不支援部分遮蔽的主機會忽略該標頭，並傳送 `***`。支援的主機**必須**使用以下格式：

| 值 | 部分遮蔽 |
| --- | --- |
| 電郵地址 | `@` 之前的部分，以及網域的第一段，各自作為一個單元遮蔽。網域其餘部分保留 |
| 姓名 | 每個字詞作為一個單元遮蔽。字詞之間的空格及 `·` 保留 |
| 電話號碼 | 先移除空格，然後把整個號碼作為一個單元遮蔽 |
| 頁面的 `slug` | `***` |
| 受保護欄位，見 5.7 | `***` |
| 任何其他已遮蔽的值 | `***` |

單元按其長度及內容遮蔽：

| 單元 | 遮蔽方式 | 例子 |
| --- | --- | --- |
| 1 至 4 個字元 | 第一個字元，然後 `***` | `jane` 變為 `j***` |
| 5 個或以上，並有 `A` 至 `Z` 的字母（不論大小寫） | 首兩個字元、`***`、最後一個字元 | `alice` 變為 `al***e` |
| 5 個或以上，並沒有字母 | 第一個字元、`***`、最後一個字元 | `55550123` 變為 `5***3` |

因此 `jane@example.com` 變為 `j***@ex***e.com`，而 `Jane Example` 變為 `J*** Ex***e`。載有多個地址的欄位並不是一個地址，因此變為 `***`。

- 原封不動送回的遮蔽值，不論採用哪種方式，都**必須**讓已儲存的值保持原狀，令「讀取、修改、寫回」是安全的。
- `if_lect` 快照以傳送它的請求所用的方式比較。插件**必須**在讀取及寫入時傳送相同的 `x-mask-style`。
- 插件**不得**把已遮蔽的值當作資料，例如當作電郵地址或查找用的鍵。部分遮蔽的值可能看似真實的地址。
- 部分遮蔽仍會透露值的一部分，而常見的網域很容易猜到。插件**應**只在有人需要分辨記錄之處才要求使用。

### 8.6 搜尋已標示的欄位

搜尋回傳哪些頁面，會透露這些頁面的某些資料。如插件可以搜尋一個顯示為 `***` 的值，便可逐個字元推算出該值。因此對已遮蔽的值作篩選或搜尋，本身就是一種披露。

「已標示欄位」是指在 `sensitiveFields`（5.7）中，由擁有該類型的插件或由主機自己的設定，為該頁面類型宣告的欄位。以標示為準，而非欄位的名稱：名為 `email` 但沒有標示的欄位不受涵蓋，名為 `badge` 而有標示的則受涵蓋。`GET /content-meta` 以 `sensitive_fields` 列出每個類型的已標示欄位。

支援 `sensitiveFields` 的主機**必須**採用以下規則：

| 請求 | 是否容許 |
| --- | --- |
| 對已標示欄位使用 `range_key` | 永不 |
| 對已標示欄位使用 `field_key`，或在搜尋中使用 `path` | 只限獲准使用者 |
| 自由文字，或已標示欄位的上層路徑 | 容許，但除非有獲准使用者，否則會略去已標示欄位 |
| 對已標示欄位使用 `sort` | 忽略，與未知的值一樣 |

「獲准使用者」是指主機已從 `x-acting-user-token` 確認、其工作階段仍然有效，而且本身角色容許看到個人資料的使用者。主機**不得**以 `x-acting-user-id`、插件的陳述或背景工作的 token 代替。擁有該頁面類型亦非例外。

- 被拒絕的請求回應 `403 { "error": "masked_field", "field": "email" }`。跨越多個類型的搜尋，只要其中任何一個類型標示了該欄位，便會被拒絕。
- 結果的遮蔽方式與任何其他讀取相同（8.5, 8.8）。
- 主機**應**限制一個使用者可經一個插件進行多少次這類搜尋，超出時回應 `429 sensitive_search_limited`。它**應**記錄每次搜尋，但不記錄搜尋文字。

主機**可**遮蔽已標示欄位以外的內容（8.5）。這些其他值仍可搜尋，因此對該類型有讀取權的插件**可以推算出**它們。擁有頁面類型的插件**應**標示其中每個個人資料欄位。

### 8.7 查找電郵地址

此路由為**選用**。沒有此路由的主機回應 `404`。

插件有時需要憑所得的地址認出某人，例如在沒有使用者登入的公開表單上。`POST /pages/lookup` 只回答這個問題，別無其他。它不是搜尋：第 8.6 節照舊適用於所有清單及搜尋。

```json
{ "page_type": "contact", "fields": ["email[*].email"], "value": "jane@example.com" }
```

它回應最多 100 個載有該地址的頁面的 id，或空清單：

```json
{ "ids": [42] }
```

- 插件需要該類型的讀取範圍，**以及**已批准的能力 `lookup:contact`（以頁面類型命名）。主機**不得**由讀取或寫入權推斷出這項能力。
- 已獲批准的插件，不論由誰使用都會得到回應：沒有使用者，或使用者不可看到該欄位，均是如此。這是刻意與第 8.6 節不同的。
- 主機**必須**配對整個地址，不分大小寫。它**不得**接受地址的一部分、模式、範圍或多個值。
- 主機亦**必須**配對在欄位標示之前已儲存的地址，否則在能夠做到之前須拒絕查找。
- `fields` 列出 1 至 8 個已標示欄位，類別為 `pii`、種類為 `email`，並容許完全相符的搜尋。主機**必須**拒絕任何其他欄位。電話號碼及身分證明號碼很短，足以逐一嘗試。
- 主機**必須**只回傳 id（由小至大排列）及其 uuid（9.12），而不說明哪個欄位相符。以 id 讀取的頁面仍然遮蔽。多個頁面可能載有同一地址，而最小的 id 不一定是最舊的頁面。使用哪個頁面由插件選擇。
- 主機**必須**限制一個插件可進行多少次查找。它**應**給予每個經 `x-acting-user-token` 確認的使用者獨立的額度，使公開頁面的流量不會用盡他們的額度。它**必須**記錄每次查找，但不記錄地址。

該回應仍會透露一些資料：獲批准的插件可檢查某地址是否有記錄，並可在限額內猜測地址。主機**應**在管理員批准之處說明這一點。插件**不得**向身分不明的訪客顯示結果。

錯誤表示「不知道」，而非「沒有此人」。插件**不得**因查找失敗而建立記錄。

錯誤：400 `invalid_body`、`page_type_required`、`invalid_fields`、`invalid_value`；403 `forbidden_page_type`、`forbidden_capability`；429 `lookup_limited`。

### 8.8 看到真實的聯絡資料

有些插件無法以已遮蔽的值運作。向賓客發送電郵的插件需要他們的地址。這類插件在 `capabilities` 中請求 `reveal:` 並後接頁面類型，例如 `reveal:guest`。

- 插件需要該類型的讀取範圍，**以及**已批准的能力。主機**不得**由讀取或寫入權，或由擁有該類型，推斷出這項能力。
- 適用於任何頁面類型的插件，例如匯出工具，**可**請求 `reveal:*`。主機隨後提供每個頁面類型以供批准。它**不得**提供或接受對 `reveal:*` 本身的批准，因此每個類型仍是獨立的決定。
- `reveal:*` 是在版本 1 首次發表之後加入的。不認識它的主機不會提供任何選項，而有關值會保持遮蔽。
- 對已批准的類型，主機在每個頁面回應中，按儲存的原樣傳送姓名、電郵地址、電話號碼及類別為 `pii` 的已標示欄位。類別為 `phi` 的欄位**必須**保持遮蔽。
- 類別為 `spi` 的欄位，單有批准並不足夠。只有在 `x-acting-user-token` 證明了一位擁有 `pii:reveal` 的使用者，**並且**指明其工作階段時，主機才傳送它們。對於背景工作，它們**必須**保持遮蔽，即使該工作指明了使用者。
- 如請求指明行事使用者，主機亦**必須**檢查該使用者。只有在 `x-acting-user-token` 證明了該使用者，而該使用者擁有 `pii:reveal` 時，才傳送真實值。單獨的 `x-acting-user-id` 不是證明，因此有關值保持遮蔽。
- 沒有指明使用者的請求，是背景工作或公開頁面。這時只由批准決定。
- 在沒有使用者的情況下傳送真實值的插件，例如按排程傳送，**必須**確保傳送甚麼及送往何處是由擁有 `pii:reveal` 的人選定。否則不可看到該等值的使用者便可令它們送到自己手上。
- 插件為已登入使用者作出的每次呼叫，都**必須**傳送行事使用者的 token。主機無法察覺插件略去了它，因此批准即是決定把資料託付給該插件。主機**應**在管理員批准之處說明這一點。
- 插件隨時可能被拒絕：批准可以撤銷，而另一位使用者可能沒有該權限。它仍**必須**按 8.5 所述處理已遮蔽的值，並且**不得**把兩個已遮蔽的記錄當作同一人。
- `x-mask-style: partial` 仍會遮蔽有關值。插件可在不需要真實值之處使用它。
- 主機**必須**記錄每次披露，載明插件、使用者（如有）及頁面，但不記錄有關值。

### 8.9 得知誰已登入

`x-cms-user` 中的 `id` 識別使用者，插件**應**以它作自己的記錄。有些插件必須把使用者與某人輸入的電郵地址配對，例如規則中指明的批准人。這類插件在 `capabilities` 中請求 `identity:email`。

- 沒有批准時，主機以 `***` 作為 `email`。獲批准後，它在 `x-cms-user` 標頭中傳送已登入使用者自己的地址。`name` 可保持遮蔽。
- 主機**不得**傳送由多個使用者共用的地址，因為它無法說明是哪一位登入了。這時它傳送 `***`。
- 該批准只涵蓋已登入的使用者。它不給予對其他使用者地址或頁面內地址的存取權。
- 插件**必須**把已遮蔽的電郵地址或姓名當作不屬於任何人。它**不得**把 `***` 與 `***` 比較，亦**不得**把它儲存為擁有人、批准人或收件人。
- 如某規則取決於某人是誰，而任何一方已被遮蔽，插件**必須**拒絕該動作。例如「任何人不可批准自己的申請」這條規則。
- 沒有 `pii:reveal` 的已登入使用者，在頁面中讀取自己的地址時會得到 `***`。知道該地址的插件，如該欄位沒有標示（5.7），可以在 `GET /pages` 使用 `field_key` 及 `field_values`，查詢哪些頁面載有它。

## 9. 主機 API：核心

所有路徑都在 `/__cms` 之下，並需要 4.5 的標頭。讀取需要該頁面類型的讀取範圍，寫入則需要寫入範圍。呼叫中凡有頁面或標籤的 id，都可改用其 `uuid`，見 9.12。

| 方法及路徑 | 用途 |
| --- | --- |
| `GET /protocol` | 版本及模組，見 16.2 |
| `GET /pages` | 列出一個類型的頁面 |
| `POST /pages/list-batch` | 以一次呼叫取得多份清單 |
| `POST /pages/search` | 跨類型搜尋 |
| `POST /pages/lookup` | **選用**。以完全相符的電郵地址尋找頁面，見 8.7 |
| `GET /pages/:id` | 讀取一個頁面 |
| `POST /pages` | 建立 |
| `POST /pages/batch` | 建立多個 |
| `PUT` 或 `PATCH /pages/:id` | 部分更新 |
| `PATCH /pages/batch` | 更新多個 |
| `POST /pages/duplicate` | 複製下層或相連的頁面 |
| `DELETE /pages/:id` | 移到回收筒 |
| `DELETE /pages/batch` | 把多個移到回收筒 |
| `DELETE /pages/children` | 把下層或相連的頁面移到回收筒 |
| `GET /content-meta` | 類型、語言、分類、路徑 |
| `POST /tags/ensure` | 尋找或建立標籤 |
| `POST /taxonomies/ensure` | 尋找或建立分類 |

### 9.1 `GET /pages`

| 參數 | 意思 |
| --- | --- |
| `page_type` | **必需** |
| `limit` | 1 至 500，預設 50 |
| `offset` | 預設 0 |
| `q` | 自由文字 |
| `page_id` | 上層頁面 |
| `fields` | 要回傳的頁面欄，以逗號分隔 |
| `ids`、`slugs` | 各最多 500 個，符合任何一個即可 |
| `pointer_key` 連同 `pointer_value` 或 `pointer_values` | 其指標等於最多 500 個值之一的頁面 |
| `field_key` 連同 `field_value` 或 `field_values` | 其頂層屬性等於最多 50 個值之一的頁面 |
| `range_key` 連同 `range_from`、`range_to` | 包含上下限。上下限為數字時以數字比較 |
| `include_tags=1` | 加入標籤物件 |
| `include_live_status=1` | 加入 `isPublished` |
| `count=0` | 略過計數。此時 `total` 為 `-1` |

```json
{ "pages": [], "total": 0, "limit": 50, "offset": 0 }
```

結果按 `updated_at` 然後 `id` 排序，兩者均為由大至小。使用 `include_tags` 時，`tags` 是由 `{ id, name, taxonomy, taxonomy_slug }` 組成的清單。對已標示欄位作相等篩選，需要獲准使用者；沒有獲准使用者時，`q` 會略去已標示欄位（8.6）。

`pointer_value` 及 `field_value` 以文字比較，因此只配對以文字儲存的值。數字範圍只配對以數字儲存的值。要作篩選的屬性，請以該篩選所需的形式儲存。

錯誤（400）：`page_type_required`、`invalid_fields`、`invalid_ids`、`too_many_lookup_values`、`pointer_key_and_value_required_together`、`invalid_pointer_key`、`too_many_pointer_values`、`field_key_and_value_required_together`、`invalid_field_key`、`too_many_field_values`、`range_key_and_bound_required_together`、`invalid_range_key`。來自 8.6：403 `masked_field`、429 `sensitive_search_limited`。使用 `include_live_status` 時：403 `forbidden_live_source`、503 `live_source_unavailable`。

### 9.2 `POST /pages/list-batch`

```json
{
  "queries": [
    {
      "key": "sessions",
      "page_type": "session",
      "limit": 100,
      "sort": "weight",
      "order": "asc",
      "group_by": { "tag_taxonomy": "track", "include_untagged": true }
    }
  ]
}
```

- 最多 20 項查詢，其 limit 合計**必須**不超過 500。
- `sort` 為 `weight`、`name`、`created_at`、`updated_at` 或 `published_at`。
- 每項查詢**可**使用 `field_*`、`range_*` 及 `ids` 篩選。

```json
{
  "pages_by_type": {
    "sessions": { "pages": [], "groups": [{ "tag": null, "pages": [] }] }
  }
}
```

錯誤：400 `invalid_query`、`duplicate_key`；403 `masked_field` 及 429 `sensitive_search_limited`（8.6）；413 `batch_too_large`，並附 `max`。

### 9.3 `POST /pages/search`

```json
{
  "page_types": ["event"],
  "criteria": [{ "term": "gala", "path": "title" }, { "tags": [4, 9] }],
  "operator": "AND",
  "limit": 20,
  "page": 1,
  "sort": "updated_at",
  "order": "desc",
  "include_tags": false
}
```

- `page_types` 或 `page_type` 指明類型。如沒有提供或為 `"all"`，搜尋涵蓋呼叫者讀取範圍內的所有類型。
- 沒有 `path` 的 `term` 會配對頁面名稱及內容。`path` 是來自 `path_specs`（9.10）的 lect 路徑，其中 `[*]` 配對任何項目。
- 同一條件中的 `tags` **必須**全部存在於頁面。
- `operator` 為 `AND`（預設）、`OR` 或 `NOT`。
- 空的 `criteria` 清單會配對所選類型的每個頁面。
- `limit` 為 1 至 500，預設 20。`page` 由 1 開始。
- `sort` 為 `id`、`name`、`slug`、`weight`、`created_at`、`updated_at`，或未加密的 blueprint 路徑。未知的值會改用 `updated_at`。

```json
{
  "pages": [], "total": 0, "limit": 20, "offset": 0,
  "pagination": { "total": 0, "totalPages": 1, "currentPage": 1, "limit": 20 },
  "page_types": ["event"],
  "sealed": false
}
```

回應中的 `sealed` 說明是否已搜尋已標示欄位，這需要獲准使用者（8.6）。呼叫者**不得**能夠藉提出要求而啟用它。呼叫者**可**傳送 `"sealed": false` 以略去這些欄位。

錯誤：400 `invalid_body`、`invalid_criteria`、`page_type_required`；403 `masked_field` 及 429 `sensitive_search_limited`（8.6）。

### 9.4 `GET /pages/:id`

回應 `{ "page": Page }`。此處的 `tags` 是標籤 **id** 的清單。接受 `include_live_status=1`。錯誤：400 `invalid_id`、404 `not_found`。

### 9.5 `POST /pages`

```ts
{
  page_type: string,
  uuid?: string, id?: number, name?: string, slug?: string, lect?: object,
  weight?: number, start?: string, end?: string, timezone?: string,
  page_id?: string | number, tags?: (string | number)[]   // uuid 或 id，見 9.12
}
```

回應 `201 { "page": Page }`。`weight` 預設為 5，`name` 預設為 `Untitled <type>`。插件**可**自行選定 `uuid`（新的隨機值），讓相關頁面在建立之前便可互相引用。在只認識 id 的主機上（9.12），它改為選定一個數字作為 `id`。

| 狀態碼 | `error` |
| --- | --- |
| 400 | `invalid_body`、`page_type_required`、`invalid_id`、`invalid_tags`、`invalid_page_id`、`parent_not_found`、`unknown_acting_user`、`invalid_uuid` |
| 401 | `acting_token_required`（該頁面須付費，見 10.6） |
| 402 | `insufficient_credits` |
| 403 | `forbidden_page_type` |
| 409 | `id_conflict`、`uuid_conflict`、`limit_exceeded` |

`insufficient_credits` 包含 10.6 所述的 `credit` 物件。`limit_exceeded` 包含 `violation` 物件：`{ pluginId, key, label, pageType, scope, limit, current, attempted }`。

### 9.6 `POST /pages/batch`

`{ "pages": [...] }`，最多 100 個條目，形式與 9.5 相同。

```json
{ "created": [], "errors": [{ "index": 3, "error": "parent_not_found" }], "count": 0 }
```

配額及點數檢查適用於整批：要麼全部符合，要麼一個也不建立。其他問題按項目回報，因此 `200` 回應可能載有錯誤。呼叫者**必須**查看 `errors`。條目**可**以同一批中另一條目所要求的 `uuid` 或 `id` 作為其 `page_id`。

### 9.7 更新

`PUT` 及 `PATCH /pages/:id` 是相同的部分更新。主體接受 9.5 中除 `id`、`uuid` 及 `page_type` 以外的任何欄位，另加：

| 欄位 | 意思 |
| --- | --- |
| `lect` | 按 8.4 的規則合併 |
| `tags` | 取代頁面的標籤 |
| `if_lect` | 呼叫者最近收到的 `lect` 原樣，包括遮蔽及鍵的次序。如與目前的不同，則不寫入任何內容，主機回應 `409 version_conflict` |
| `version_action` | 此版本的標籤文字，最多 120 個字元 |

回應 `{ "page": Page }`。在保存歷史的主機上，每次更新都**必須**建立新版本。只要變更取決於先前讀到的內容，便**建議**使用 `if_lect`。在 `start`、`end`、`timezone` 及 `page_id` 中，null 會清除該值。

錯誤：9.5 中適用的錯誤，另加 400 `invalid_if_lect`、404 `not_found` 及 409 `version_conflict`。

`PATCH /pages/batch` 接收 `{ "pages": [{ id, lect, version_action? }] }`，最多 100 個條目，並回應 `{ updated, errors, count }`。項目錯誤：`invalid_item`、`invalid_id`、`duplicate_id`、`invalid_lect`、`not_found`、`forbidden_page_type`。

### 9.8 `POST /pages/duplicate`

複製某一類型中具有相同上層頁面或相同指標的所有頁面。

```ts
{
  source_page_type: string,
  source_page_id?: number,            // 只可使用一種選擇條件
  source_pointer_key?: string, source_pointer_value?: string,
  target_page_id?: number,
  lect?: object,                      // 合併到每個副本
  drop_lect?: string[],               // 先移除的頂層鍵
  cursor?: number
}
```

```json
{ "count": 1000, "next_cursor": 5120, "done": false }
```

一次呼叫最多複製 1000 個頁面。把 `cursor` 設為 `next_cursor` 並重複呼叫，直至 `done` 為 true。標籤不會複製。錯誤（400）：`source_page_type_required`、`selector_required`、`ambiguous_selector`、`pointer_key_and_value_required_together`、`invalid_page_id`、`invalid_cursor`。副本的收費與新頁面相同，並有相同的 `401` 及 `402` 回應（9.5）。

### 9.9 刪除

刪除會把頁面移到回收筒，管理員可從那裏還原。

- `DELETE /pages/:id` 回應 `{ "ok": true, "id": 1201 }`。它亦會撤回已發佈副本。
- `DELETE /pages/batch` 接收 `{ "ids": [...] }`，最多 100 個，並回應 `{ "ok": true, "trashed": 2 }`。
- `DELETE /pages/children` 接收 `page_type`，連同 `parent_page_id`，或連同 `pointer_key` 及 `pointer_value`（兩者均為文字）。它回應 `{ "trashed": 1000, "done": false }`，每次呼叫最多處理 1000 個頁面。重複相同的請求，直至 `done`。它不會撤回已發佈副本。選擇條件的錯誤與 9.8 相同。

### 9.10 `GET /content-meta`

`types` 及 `tags` 為**選用**，是以逗號分隔的頁面類型及分類 slug 清單，用以縮窄回應。

```json
{
  "page_types": ["event"],
  "languages": ["en", "fr"],
  "default_language": "en",
  "taxonomies": [{ "name": "Track", "slug": "track" }],
  "path_specs": {
    "event": [
      { "path": "date", "kind": "scalar" },
      { "path": "title", "kind": "localized" },
      { "path": "_pointers.venue", "kind": "pointer" },
      { "path": "speakers[*].name", "kind": "localized" }
    ]
  },
  "sensitive_fields": { "event": ["speakers[*].email"] },
  "tags": [{ "id": 4, "name": "Design", "taxonomy_slug": "track" }]
}
```

`page_types` 永遠列出呼叫者的整個讀取範圍。在 `types` 中指明該範圍以外的類型，會得到 `403 forbidden_page_type`。`sensitive_fields` 只列出有已標示欄位的類型，而 `tags` 只在要求時出現。

### 9.11 標籤與分類

`POST /tags/ensure` 接收 `{ "tags": [{ "taxonomy": "track", "name": "Design" }] }`，最多 200 個條目。`taxonomy` 是 slug。它回應 `{ "tags": [{ taxonomy, name, id }], "errors": [] }`，項目錯誤為 `name_required` 及 `unknown_taxonomy`。它需要至少一個類型的寫入範圍。

`POST /taxonomies/ensure` 接收 `{ "names": ["Track"] }`，最多 100 個名稱，每個最長 200 個字元（`400 invalid_taxonomy_name`）。它回應 `{ "taxonomies": [{ name, slug }] }`。它需要已批准的能力 `taxonomy:create`；否則主機回應 `403 { "error": "forbidden_capability", "capability": "taxonomy:create" }`。

### 9.12 Id 與 uuid

頁面或標籤的 `id` 只屬於主機的資料庫內部，見核心協定[第 4.4 節](cms-core-protocol.md#44-id-與-uuid)。插件以 `uuid` 識別頁面及標籤。由於先有 id，版本 1 兩者都支援，而本文件的例子仍顯示 id。

在版本 1，本節對主機屬**選用**，並**建議**遵從。遵從本節的主機在 `/protocol`（16.2）列出 `uuids`。在其他主機上，只有 id 有效。

**請求。** 凡路徑、查詢、標頭或主體中需要頁面或標籤的 id，主機**必須**同樣接受其 `uuid`。在 JSON 中，uuid 是文字，id 是數字。同一清單**可**兩者兼有。這涵蓋 `:id`、`ids`、`page_id`、`parent_page_id`、`source_page_id`、`target_page_id`、`tags` 及 `tag_ids`，以及 13.7 及 13.9 的主機路徑。錯誤維持不變，例如 `invalid_id`。

**回應。** 在回應、hook、快照及檢視請求中，凡有已存在的頁面或標籤的 id，主機**必須**在旁邊提供 uuid：

| Id | Uuid |
| --- | --- |
| 頁面或標籤的 `id`、`tagId` | `uuid` |
| `Page` 的 `page_id`、標籤的 `parent_tag` | `parent_uuid` |
| 其他地方的 `page_id` | `page_uuid` |
| `tag_id` | `tag_uuid` |
| `ids`（8.7） | `uuids`，次序相同 |
| `tags`，當它是 id 清單時（9.4） | `tag_uuids`，次序相同 |
| `published`（10.1） | `published_uuids`，次序相同 |

**指標。** manifest 中沒有 `uuids: true`（5.2）的插件，仍可讀取及寫入載有 `id`（以字串表示）的指標。因此：

- 如 `pointer_value` 是某頁面的 `id` 或 `uuid`，**必須**找出兩種形式的指標。這同樣適用於範圍為 `per_pointer` 的配額（10.5）。
- id 只有數字，uuid 則帶有連字號。讀取指標的插件**應**兩者都接受。
- 當擁有、讀取或寫入某頁面類型的每個插件都有 `uuids: true` 時，主機**應**把該類型 `_pointers` 內的 id 換成 uuid。找不到對應頁面的 id 維持不變。
- 主機所發佈的內容在任何情況下都載有 uuid，見發佈協定[第 4 節](cms-publish-protocol.md#4-快照)。

**插件。** 在列出 `uuids` 的主機上：

- 新插件**必須**只使用 uuid，並忽略所收到的 id。
- 較舊的插件**應**更換已儲存的 id：在自己的儲存空間、在狀態（10.2），以及在 `_pointers` 以外的 lect 欄位，因為主機無法認出這些欄位中的 id。
- 簽署連結**應**以 `uuid` 識別頁面。插件**應**繼續接受以前寄出、載有 id 的連結。

`uuid` 不能證明傳送者是誰。權限檢查及簽署維持不變。

## 10. 主機 API：選用模組

### 10.1 發佈

`POST /pages/publish` 會把草稿公開，因此除每個頁面的寫入範圍外，亦需要已批准的能力 `publish:trigger`。沒有時，主機回應 `403 { "error": "forbidden_capability", "capability": "publish:trigger" }`。它接收 `{ "ids": [...] }`，最多 100 個：

```json
{
  "published": [1201],
  "errors": [{ "index": 1, "id": 1202, "error": "publish_failed", "failed_targets": ["plugin:search"] }],
  "count": 1
}
```

項目錯誤：`invalid_id`、`duplicate_id`、`not_found`、`forbidden_page_type`、`no_publish_targets`、`publish_failed`、`submission_publish_refused`、`regulated_publish_refused`、`publish_rules_unavailable`。最後一項表示擁有該類型的插件不在線，而其規則不明（5.7），因此稍後可能成功。`failed_targets` 列出沒有確認的目的地。其他目的地可能已成功。

`POST /ingest/submissions` 要求主機匯入公開網站直接寫入發佈庫、屬於提交內容類型（5.7）的記錄。它需要 `submission` hook，否則主機回應 `403 submission_hook_required`。它回應 `{ "ok": true, "scanned": 40, "created": 8, "more": true }`。每次呼叫只做有限的工作。當 `more` 為 true 時請重複呼叫。

### 10.2 狀態

小型 JSON 記錄，描述此插件與此主機的關係，例如已連接的帳戶。

| 請求 | 回應 |
| --- | --- |
| `GET /state?prefix=` | `{ "state": [{ key, value, updated_at }] }` |
| `GET /state/:key` | `{ key, value, updated_at }` 或 `404` |
| `PUT /state/:key` 連同 `{ "value": ... }` | `{ "ok": true, "key": "..." }` |
| `DELETE /state/:key` | `{ "ok": true, "key": "..." }` |

鍵須符合 `^[a-z0-9._-]{1,64}$`。主機**必須**支援至少 64 KiB 的值，以及每個插件至少 100 個鍵。錯誤：400 `invalid_key`、`invalid_prefix`、`missing_value`、`unserializable_value`；409 `too_many_keys`，並附 `max_keys`；413 `value_too_large`，並附 `max_bytes`。

狀態**並非**密鑰庫。插件**必須**只把 `404` 視為不存在。任何其他失敗都表示狀態不明。

### 10.3 序號

用於編號的原子計數器。

鍵的格式與狀態的鍵相同。

- `GET /sequences/:key` 回應 `{ "key": "invoice", "value": 0 }`。未使用過的序號讀作 0。
- `POST /sequences/:key/next` 把數值加一，並回應新的值。

同時進行的呼叫**必須**得到不同的值。容許有空缺，因為呼叫者取得號碼後可能失敗。序號**應**在插件移除後仍然保留。主機**可**限制數目，超出時回應 `409 too_many_sequences`。

### 10.4 檔案

檔案存放在主機的儲存空間，位於已批准的前綴之下。

| 請求 | 回應 |
| --- | --- |
| `GET /files?prefix=&delimiter=/&limit=&cursor=` | 清單 |
| `GET /files?key=` | 位元組 |
| `HEAD /files?key=` | 中繼資料標頭 |
| `PUT /files?key=` 連同原始主體 | `{ "ok": true, "key": "...", "size": 1024 }` |

```json
{
  "objects": [{
    "key": "reports/a.csv", "size": 1024, "etag": "...", "http_etag": "\"...\"",
    "uploaded": "2026-04-01T09:00:00.000Z", "content_type": "text/csv"
  }],
  "delimited_prefixes": [],
  "truncated": false
}
```

`limit` 為 1 至 1000。當 `truncated` 為 true 時，傳送 `cursor` 以繼續。此版本沒有定義刪除。

| 狀態碼 | `error` |
| --- | --- |
| 400 | `invalid_key`、`invalid_prefix`、`invalid_delimiter`、`invalid_limit`、`conflicting_query` |
| 403 | `file_storage_not_enabled`（未宣告）、`file_storage_not_approved` |
| 409 | `file_upload_policy_changed` |
| 413 | `file_too_large`，並附 `max_bytes` |
| 422 | `file_scan_rejected` |
| 501 | `file_storage_unavailable` |
| 503 | `file_scan_unavailable`、`file_upload_unconfirmed`，後者並附 `operation_id` |

收到 `file_upload_unconfirmed` 後，插件**應**先以 `HEAD` 檢查，才再次上載。

### 10.5 限額

插件宣告配額。主機讓管理員設定它們，並在建立頁面的每種途徑上執行，包括主機自己的編輯器。

```ts
{
  key: string,                 // ^[a-z0-9_]{1,64}$
  label?: string, description?: string,
  page_type?: string,          // 除 per_second 外均為必需
  scope: "total" | "per_parent" | "per_pointer" | "per_second",
  pointer_key?: string,        // per_pointer 必需
  default?: number
}
```

最多接受 20 項。`per_second` 只供插件為自己的工作調節速度作參考。主機會回報它，但不會執行。

`GET /limits?page_id=&pointer_value=` 回應：

```json
{
  "limits": [{
    "key": "guests_per_event", "label": "Guests per event", "description": "",
    "page_type": "guest", "scope": "per_parent", "pointer_key": null,
    "value": 500, "configured": true, "usage": 120
  }]
}
```

沒有限制時 `value` 為 null。如請求沒有指明計數所需的上層頁面或指標，`usage` 為 null。

### 10.6 點數

插件動作的價格，由主機管理的結餘支付。由哪個錢包支付，以及經常性費用何時到期，載於功能協定[第 7 節](cms-features-protocol.md#7-點數)。

```ts
{
  key: string,                 // ^[a-z0-9_]{1,64}$
  label?: string, description?: string, unit?: string,
  charge: "page_create" | "metered" | "recurring",
  currency?: string,           // 預設為 "credit"
  page_type?: string,          // page_create 必需
  default?: number,
  per?: number, period?: "month", billing?: "advance" | "arrears",   // 經常性費用
  plugin_only?: boolean        // 只由插件自己的錢包支付
}
```

最多接受 40 項。貨幣不明的條目**必須**捨棄，永不以另一種貨幣收費。主機自行收取 `page_create`。插件收取 `metered` 費用，並就 `recurring` 費用回報用量。

使用者只有在 `x-acting-user-token` 證明其身分時才付費（4.6）。如請求只以 `x-acting-user-id` 指明使用者，主機**不得**為此從任何錢包扣取點數：

- `POST /credits/charge` 回應 `401 acting_token_required`。
- 建立或複製須付費的頁面，會得到相同回應，並且不會建立任何內容。沒有價格的頁面類型不受影響。
- `POST /credits/usage` 如會開始或重新開始一項訂閱，亦得到相同回應。沒有 token 的排程回報，只能更新使用者已有的訂閱。

完全沒有行事使用者而建立的頁面，例如來自公開表單，不會收費。

**`GET /credits`** 回應 `{ balance, shared_balance, balances, shared_balances, plugin_balances, credits: [...] }`。複數形式的欄位以貨幣為鍵。每項點數有 `key`、`label`、`description`、`charge`、`currency`、`page_type`、`unit`、`value`、`configured`、`plugin_only`，經常性費用另有 `per` 及 `billing`。

**`GET /credits/quote?key=&quantity=`** 回應 `{ key, currency, unit_cost, quantity, total, balance, shared_balance, plugin_balance, plugin_only, affordable }`。

**`POST /credits/charge`** 接收 `{ key, quantity, charge_id?, entity_type?, entity_id?, note? }`，並需要經證明的行事使用者。它回應 `{ ok, charged, currency, balance, source? }`。

- `quantity` 為 1 至 1,000,000。
- `charge_id` 須符合 `^[A-Za-z0-9._:-]{1,128}$`，並令收費具冪等性。插件**應**每次都傳送。重用於另一項收費，會得到 `409 charge_id_conflict`。
- 收費**必須**由一個錢包全數支付，否則完全不支付。

不足時回應 `402`：

```json
{
  "error": "insufficient_credits",
  "credit": {
    "currency": "credit", "required": 50, "balance": 10,
    "shared_balance": 0, "plugin_balance": 0
  }
}
```

錯誤（400）：`key_required`、`invalid_quantity`、`invalid_charge_id`、`acting_user_required`、`unknown_acting_user`、`unknown_credit_key`、`not_metered`。錯誤（401）：`acting_token_required`。

**`POST /credits/plugin-grant`** 調整插件自己的錢包。它接收 `{ amount, currency?, grant_id, note? }`，其中 `amount` 是非零整數，而 `grant_id` 須符合 `^[A-Za-z0-9._:-]{1,100}$`。它回應 `{ ok, duplicate, currency, amount, plugin_balance }` 或 `409 grant_conflict`。如負數金額超出結餘，則回應 `402 { "error": "insufficient_credits", "balance": 10, "required": 50 }`。錯誤（400）：`invalid_amount`、`invalid_grant_id`、`unknown_currency`。

**`POST /credits/usage`** 接收 `{ key, quantity, user_id? }`，數量為經常性費用目前的總數，而非增減量。沒有 `user_id` 時適用於行事使用者，而經證明的行事使用者不可為他人回報。它回應 `{ ok, currency, subscription }`。錯誤（400）：`key_required`、`invalid_quantity`、`unknown_credit_key`、`not_recurring`、`user_required`、`unknown_user`、`acting_user_conflict`。錯誤（401）：`acting_token_required`。

**`GET /credits/subscriptions?user_id=`** 回應 `{ subscriptions: [{ key, user_id, quantity, peak_quantity, status, next_charge_at, last_charged_at }] }` 或 `400 invalid_user_id`。

### 10.7 審計與保留

**`POST /audit/events`** 記錄插件經自己的介面顯示或匯出了內容。

```json
{
  "events": [{
    "action": "report.viewed", "page_id": 1201,
    "event_class": "read", "detail": { "rows": 40 }
  }]
}
```

- 1 至 100 個事件。`action` 須符合 `^[a-z][a-z0-9_.-]{0,63}$`。`event_class` 為 `read`（預設）或 `export`。
- `detail` 不可巢狀：最多 20 個符合 `^[a-z][a-z0-9_]{0,39}$` 的鍵，文字最長 200 個字元，JSON 合計 2000 個字元。它**不得**載有電郵地址或其他個人資料。
- 驗證錯誤為 `400 { error, index }`：`invalid_event`、`invalid_action`、`invalid_page_id`、`invalid_event_class`、`invalid_detail`、`detail_contains_email`。

回應為 `{ recorded, errors }`。項目錯誤包括 `not_found` 及 `forbidden_page_type`。

**`GET /audit/events?page_id=&limit=&before=`** 回應 `{ events: [...], next }`，由新至舊排列，每次最多 200 個。每個事件有 `seq`、`event_id`、`occurred_at`、`action`、`event_class`、`outcome`、`actor_user_id`、`actor_name`、`actor_email` 及 `detail`。兩個用於顯示使用者的欄位**可**一直為 null。

**`POST /holds`** 令頁面在某日期之前不會被永久刪除。

```json
{ "holds": [{ "page_id": 1201, "keep_until": "2033-12-31", "reason": "Tax record" }] }
```

最多 100 個不同的頁面，`reason` 為 1 至 500 個字元。回應為 `{ holds: [{ page_id, status, keep_until? }] }`，其中 `status` 為 `placed`、`extended`、`unchanged`、`held_by_other`、`not_found` 或 `forbidden_page_type`。插件可以延長保留，但**不得**能夠縮短保留。

## 11. 生命週期 hook

*模組：Hooks。* 對每個已訂閱的事件，主機傳送 `POST /__plugin/hooks/<event>`：

```json
{
  "event": "update",
  "page": { "id": 1201, "uuid": "...", "page_type": "event" },
  "pages": [{ "id": 1201, "uuid": "...", "page_type": "event" }],
  "user": { "id": 42, "email": "***", "name": "***", "role": "editor" }
}
```

| 事件 | 時間 |
| --- | --- |
| `create` | 已建立頁面 |
| `submission` | 已匯入來自公開網站的記錄 |
| `update` | 已儲存頁面 |
| `publish`、`unpublish` | 發佈狀態已改變 |
| `delete` | 頁面已移到回收筒 |

- `pages` 載有最多 100 個條目。`page` 永遠是當中的第一個。如有 `pages`，插件**必須**處理它。
- 背景工作的 `user` 為 null。
- Hook 是通知。傳送是非同步的，會盡力而為，但不保證次序。失敗**不得**撤銷有關變更。
- 通知不載有內容。需要該頁面的插件以 `GET /pages/:id` 讀取，這會套用其已批准的範圍。
- 如插件的已批准範圍不涵蓋受存取限制頁面的類型，主機**必須**不向它提供該等頁面。
- 插件**必須**按 `x-cms-operation-id` 保持冪等，**應**盡快回應任何 `2xx`，並**應**把較慢的工作放入佇列。
- 在 hook 中寫入主機可能觸發另一個 hook。插件**必須**防止循環。

## 12. 發佈目標

*模組：Publishing。* 有 `publishTarget: true` 的插件，經管理員批准後可接收已發佈的內容（12.1）。主機會**等候**這些呼叫完成。非 2xx 的回應會向編輯者回報為失敗的目標。快照載有甚麼，以及頁面何時發佈或撤回，載於 [CMS 發佈協定](cms-publish-protocol.md)。

| 請求 | 主體 | 是否必要 |
| --- | --- | --- |
| `POST /__plugin/publish/page` | 快照 | 是 |
| `POST /__plugin/publish/remove` | `{ "uuid": "..." }` | 是 |
| `POST /__plugin/publish/tags` | `{ "tags": Tag[] }` | 否，`404` 會被忽略 |
| `POST /__plugin/publish/remove-tag` | `{ "tagId": 4, "uuid": "..." }` | 否，`404` 會被忽略 |

```json
{
  "page": { "id": 1201, "uuid": "...", "parent_uuid": null, "page_type": "event", "lect": "{\"date\":\"2026-05-01\"}" },
  "tags": [{ "uuid": "link-uuid", "tag_id": 4, "tag_uuid": "tag-uuid", "weight": 0, "slug": "design", "name": "Design" }],
  "tagCatalogue": [{
    "id": 4, "uuid": "tag-uuid", "name": "Design", "slug": "design", "weight": 0,
    "taxonomy_slug": "track", "parent_tag": null, "parent_uuid": null, "lect": null
  }],
  "publishedAt": "2026-04-02T10:30:00.000Z"
}
```

- **此處的 `page.lect` 是以 JSON 編碼的文字或 null**，與主機 API 不同，後者是物件。標籤中的 `lect` 亦然。
- `tags` 是頁面的「連結」。其 `uuid` 識別該連結，`tag_uuid` 則識別標籤。`tagCatalogue` 載有「標籤」本身。
- 目標**必須**以 `uuid` 尋找及連結頁面與標籤。id 只供早於 9.12 的目標使用。
- `page` **可**載有主機的其他欄，例如 `creator` 及 `editors`。插件**不得**重新發佈它不認識的欄。
- 主機在傳送前**必須**套用 `publishLect` 及 `sensitiveFields`，即使無法連接宣告它們的插件亦然（5.7）。
- 操作**必須**具冪等性。相同的 `x-cms-operation-id` 表示同一操作。`publish/page` 按 `uuid` 新增或更新，而移除未知的 `uuid` 亦視為成功。
- 另行儲存標籤的目標**應**實作 `publish/tags`。否則改名後的標籤會一直過時，直至其頁面再次發佈。

### 12.1 目標接收甚麼

`publishTarget` 是一項請求。它沒有說明插件想要哪些頁面，因此由管理員決定，並與任何讀取權分開：

- **頁面類型**：除非管理員已為此目標批准某頁面的類型或所有類型，否則主機**不得**傳送該頁面。對沒有任何已批准類型的目標，主機**不得**傳送標籤目錄。
- **聯絡資料**：主機**必須**以 `***` 遮蔽 `lect` 內的電郵地址及電話號碼，包括頁面及標籤，除非管理員已為此目標批准。頁面本身的 `name` 及 `slug` 按原樣傳送。
- **移除**：`publish/remove` 及 `publish/remove-tag` **必須**一律傳送，即使目標沒有任何批准，令下架頁面在任何地方都有效。

沒有任何目標可接收的頁面，會回報為 `no_publish_targets`，而非已發佈。

## 13. 後台介面

*模組：Admin UI。*

### 13.1 路由

主機把 `/admin/plugins/<id>/<rest>?<query>` 對應至 `/__plugin/admin/<rest>?<query>`，方法及主體不變。

- 在主機代理任何內容之前，使用者**必須**已登入並獲准使用此插件。
- 主機**必須**只轉送以下請求標頭：`accept`、`accept-language`、`content-type`、`content-length`、`user-agent` 及 `x-requested-with`，另加 4.3 的標頭。它**不得**轉送 cookie 或授權標頭。
- 主機**必須**移除插件回應中的 `set-cookie`，套用自己的內容安全政策，並傳送 `cache-control: no-store`。
- 主機檢查內容類型時**必須**不分大小寫，並只傳送它所檢查的類型。載有多個類型的回應以第一個為準。

| 插件傳送 | 主機的處理 |
| --- | --- |
| `text/html` | 消毒（13.3）並以 UTF-8 傳送 |
| JSON、PDF、純文字、CSV、Office 檔案、壓縮檔、PNG、JPEG、GIF、WebP、音訊、影片 | 直接傳遞 |
| JavaScript | 以 `text/plain` 傳送。指令碼只可來自已批准的資源（5.6） |
| SVG、XHTML、XML、未知類型或沒有類型 | 連同阻擋指令碼的政策傳送，例如 `default-src 'none'; sandbox`。它仍可用作圖片或下載檔案 |
- 插件的重新導向**應**為 `/admin/plugins/<id>/` 之下的路徑。

### 13.2 回應模式

| 模式 | 插件傳送 | 主機的處理 |
| --- | --- | --- |
| 文件 | HTML | 消毒並回傳 |
| 片段 | HTML 及 `x-cms-chrome: 1` | 消毒並放入後台版面 |
| 用戶端檢視 | JSON、`x-cms-client-view: 1` 及 `x-cms-view-path` | 在瀏覽器中以插件的範本顯示該 JSON |

| 回應標頭 | 意思 |
| --- | --- |
| `x-cms-title` | 頁面標題，為經百分號編碼的 UTF-8 |
| `x-cms-view-path` | 以 `/templates/` 或 `/sections/` 開頭，以 `.json` 或 `.liquid` 結尾，不含 `..` |
| `x-cms-frame` | `1` 容許同一 origin 以框架嵌入 |
| `x-cms-permissions` | `camera` 要求在此頁面使用鏡頭 |
| `x-cms-editor-page-id` | 加入主機對該頁面的協作編輯。插件**必須**擁有其類型 |

### 13.3 消毒

主機**必須**從插件 HTML 中移除：並非指向已批准資源的 `<script>` 元素、內嵌指令碼的內容、`on*` 及 `srcdoc` 屬性，以及 `javascript:`、`vbscript:` 及非圖片的 `data:` 網址。對已批准的指令碼及樣式表，它**必須**自行設定完整性雜湊值。

單是移除指令碼並不足夠。HTML 經解析、清理、寫出再解析後，可能把無害的文字變成新的 script 元素。因此：

- 以 CSP nonce 容許指令碼的主機，**不得**把 nonce 交給插件範本、其資料或任何其他插件 HTML。
- 當主機把 HTML 加入頁面然後執行其指令碼時，**必須**按自己的已批准資源清單作決定，並在它所建立的元素上設定 nonce 及完整性雜湊值。它**不得**信任在 HTML 中找到的屬性。
- 如主機自己的指令碼，其標籤被插件未閉合的屬性所侵佔，主機亦**必須**拒絕它，如同瀏覽器對 nonce 的處理。

插件**不得**依賴內嵌指令碼、內嵌事件處理程式或內嵌樣式。主機的政策可以阻擋這三者。請把行為及樣式放在已批准的資源中。

### 13.4 範本

使用用戶端檢視的插件，**必須**在**兩個**路徑提供其範本：

| 路徑 | 由誰請求 |
| --- | --- |
| `/__plugin/admin/views/<path>` | 瀏覽器，經後台代理。需經驗證 |
| `/__plugin/views/<path>` | 主機。公開 |

JSON 範本按次序列出各 section：

```json
{
  "sections": {
    "main": { "type": "event-list", "settings": { "heading": "{{ title }}" } }
  },
  "order": ["main"]
}
```

每個 `type` 指明 `/sections/<type>.liquid`。範本採用 Liquid 語言：

- 輸出**必須**預設作 HTML 轉義。`| raw` 可免除轉義。明確使用 `| escape` 會轉義兩次。
- 回應的 JSON 就是範本的資料。在 section 內亦可使用 `section.id`、`section.settings` 及 `section.blocks`。
- 主機提供過濾器 `t`（翻譯某個鍵）、`l10n_number` 及 `l10n_date`，以及變數 `uiLocale` 及 `uiDirection`。它不提供其 CSP nonce（13.3）。如有 `nonce` 變數，其值為空。
- 使用 `i18n: true` 時，翻譯來自 `/locales/<code>.json`。鍵**應**以插件 id 作前綴。

範本不含資料並會被快取，因此**不得**載有任何機密內容。

範本不像資源般需要批准，因此主機**必須**確保它們只能作為資料讀取。經後台代理時，它**必須**只提供 `.json` 及 `.liquid` 檔案，只限 `trusted-ui` 插件，以 `application/json` 或 `text/plain` 傳送，並且不傳遞插件的回應標頭。

### 13.5 表單

主機**可**在表單加入隱藏的 `_cms_once` 欄位，以防止重複提交。以相同 token 再次提交時，對指令碼請求回應 `409`，或作重新導向。插件**必須**忽略不認識的表單欄位。在 `5xx` 之後**應**釋放該 token，讓使用者可以再試。此欄位亦出現在插件頁面上，因此**不得**算作批准所需的證明（6.3）。

### 13.6 欄位類型

`fieldTypes: [{ "type": "map" }]` 為 `"location:map"` 之類的 blueprint 條目提供編輯器控制項。插件在 `/__plugin/views/snippets/pagefield/map/basic.liquid` 提供它。名稱**應**以插件 id 作前綴，以免衝突。

### 13.7 主機頁面與動作

插件頁面會連結到主機自己的畫面，並提交至其動作。這些路徑屬於 *Admin UI* 模組。它們可在 `trusted-ui` 頁面使用，因為瀏覽器會在那裏傳送使用者的工作階段。`sandboxed-ui` 頁面的 origin 不透明，**不得**依賴它們。

**畫面**（`GET`）

| 路徑 | 顯示 | 查詢 |
| --- | --- | --- |
| `/admin` | 後台首頁 | 無 |
| `/admin/pages/list` | 所有頁面 | 無 |
| `/admin/pages/list/<type>` | 某一類型的頁面 | 無 |
| `/admin/pages/new` | 建立表單 | `page_type`、`return_to` |
| `/admin/pages/<id>/edit` | 編輯器。只可讀取的使用者會以相同查詢轉到閱讀檢視 | `return_to`、`language`、`native` |
| `/admin/pages/<id>/read` | 閱讀檢視 | `return_to`、`language`、`native` |
| `/admin/advanced-search` | 搜尋所有類型 | 見下文 |
| `/admin/advanced-search/<type>` | 在某一類型內搜尋 | 見下文 |

- 在插件已取代主機檢視之處，`native=1` 要求顯示主機自己的檢視（第 14 節）。主機**應**接受 `editor=cms` 作為其舊寫法。
- 搜尋採用編號的條件：`search1` 是文字，`path1` 是 9.10 所述的欄位路徑（空白表示所有欄位），`tags1` 是以逗號分隔的標籤 id 清單。然後是 `search2`，如此類推。`operator` 為 `AND`、`OR` 或 `NOT`。`pagesize` 為 1 至 100，`page` 由 1 開始，`order` 為 `ASC` 或 `DESC`，而 `sort` 為 `id`、`name`、`slug`、`weight`、`created_at` 或 `updated_at`。未知的值會改用主機的預設值。

**動作**（`POST`）

| 路徑 | 輸入 | 成功時 |
| --- | --- | --- |
| `/admin/pages/<id>/publish` | 查詢中的 `return_to` | 重新導向至 `return_to` |
| `/admin/pages/<id>/unpublish` | 查詢中的 `return_to` | 重新導向至 `return_to` |
| `/admin/pages/<id>/delete` | 無 | 把頁面移到回收筒，撤回其已發佈副本，並重新導向至主機頁面 |
| `/admin/pages/batch-weight` | JSON `{ "updates": [{ "id": 1201, "weight": 5 }] }` | `{ "success": true }` |

- `batch-weight` 設定草稿的排序。主機**必須**在一次呼叫中接受至少 1000 項更新；如 id 重複或某值不是數字，則回應 `400`。它要麼套用全部，要麼一項也不套用。
- 主機**必須**在每個動作檢查使用者本身的權限，沒有權限時回應 `403` 或 `404`。`x-cms-user` 只列出該插件的權限，因此插件無法預先得知使用者可否發佈。
- 主機**必須**拒絕並非來自自己 origin 的動作。一般表單或同源的 `fetch` 便已足夠。
- 這些動作以已登入使用者的身分進行，而非以插件的身分。插件自行進行的工作應使用主機 API（第 9 節）。
- 沒有發佈或搜尋功能的主機，以 `404` 回應該等路徑。

**`return_to`** 是主機上以 `/admin` 開頭、經百分號編碼的路徑，例如 `/admin/plugins/events/list`。主機**必須**忽略任何其他值，並改用其後台首頁。編輯器在每次儲存之間保留它，用作返回連結。

**通知**：主機可在返回的網址上加入自己的參數，例如 `flash`。除非主機能證明是自己寫的，否則**不得**把查詢中的文字當作自己的訊息顯示。因此插件不能以此方式設定主機訊息。

**內容類型**：讓管理員定義類型的主機，**應**提供 `/admin/page_types` 及 `/admin/block_types` 表單。`GET` 列出各類型。`POST` 以表單欄位 `name`、`slug`、`blueprint`（JSON，見 8.3）及 `weight` 建立類型；頁面類型另有 `block_lists` 及 `taxonomy_lists`（兩者均可重複）。成功時為重新導向。被拒絕的表單會以 `200` 傳回，因此指令碼**必須**檢查 `response.redirected`。該清單是供人閱讀的頁面。需要得知自己類型的插件應讀取 `GET /content-meta`（9.10）。

### 13.8 共用資源與範本

**圖示**：主機在 `/assets/icons.svg` 提供 SVG sprite：

```html
<svg fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
  <use href="{{ iconHrefPrefix }}#trash"></use>
</svg>
```

用戶端檢視從 `iconHrefPrefix` 取得 sprite 的網址；如主機使用快取鍵，亦會附上。主機**必須**至少定義以下符號，並按 24 乘 24 的 view box 繪製：`arrow-left`、`calendar`、`check-circle`、`chevron-down`、`chevron-right`、`cloud-upload`、`code`、`coins`、`document`、`download`、`duplicate`、`eye`、`eye-off`、`folder`、`list`、`mail-check`、`menu`、`pencil-square`、`plus`、`search`、`settings`、`tag`、`trash`、`trash-can`、`upload`、`user`、`user-group` 及 `users`。缺少的符號不會顯示任何內容，因此插件**不得**以圖示作為控制項的唯一標籤。

**範本**：用戶端檢視可按名稱顯示兩種主機範本。主機**必須**在向插件請求之前，先自行解析這些名稱。插件毋須提供或重新導向它們。

| 名稱 | 資料 |
| --- | --- |
| `color-tag-picker`，亦為 `snippets/color-tag-picker` | `value`、`label`、`action`、`returnTo` |
| `snippets/pagefield/<type>/basic` | `field`，連同 `id`、`inputName`、`label`、`value`、`placeholder` 及 `required` |

- `color-tag-picker` 顯示一個色點。有 `action` 時，它是一個選單，會把 `color`（以及如有提供的 `return_to`）提交至該網址。顏色為 `red`、`orange`、`yellow`、`green`、`blue`、`purple`、`gray`，空白則表示沒有顏色。
- `snippets/pagefield/<type>/basic` 是主機編輯器的控制項。`inputName` 是第 14 節所述的欄位名稱。主機**必須**提供 `picture`，並**應**提供其編輯器支援的其他類型。插件經 13.6 加入的類型，其名稱形式相同。

**翻譯**：`GET /admin/i18n/catalog/<locale>` 回應一個扁平的 JSON 物件，載有訊息鍵及文字，包括各插件的文字。用戶端檢視經 `t` 使用它。指令碼**可**取得它。未知的語系會得到主機的預設語系。

**媒體**：lect 內的媒體值可以是主機上的路徑，例如 `/media/2026/cover.jpg`。有媒體儲存的主機，**必須**在該處提供公開媒體，毋須登入。在另一網站上顯示它的插件，**必須**在前面加上主機的 origin。上載及提供檔案的規則載於功能協定[第 4 節](cms-features-protocol.md#4-媒體)。

**Liquid**：在採用後台版面的頁面上，以瀏覽器顯示 Liquid 的主機**應**以 `window.liquidjs` 提供 LiquidJS。需要某個版本的插件，**必須**以已批准的資源自行提供。

**樣式**：採用後台版面的頁面亦會有主機的樣式表。此版本沒有定義任何 class 名稱，因此依賴主機 class 的插件，在另一主機上可能沒有樣式。可移植的插件會提供自己的已批准樣式表。

### 13.9 在線狀態與即時編輯

**選用**。主機**可**顯示還有誰開啟了某頁面，以及他們在哪個欄位。這些路徑需要使用者對該頁面的權利。沒有它們，插件亦**必須**能夠運作，並且**必須**把任何錯誤視為「沒有其他人在此」。

| 請求 | 主體 | 回應 |
| --- | --- | --- |
| `GET /admin/api/presence/<id>` | 無 | 由 `{ user_id, user_name, user_avatar, last_seen, last_active }` 組成的陣列 |
| `POST /admin/api/presence/<id>` | `{ "lastActive": "2026-04-01T09:00:00.000Z" }` | `{ "ok": true }` |
| `DELETE /admin/api/presence/<id>` | 無 | `{ "ok": true }` |

用戶端在頁面開啟期間約每 30 秒提交一次，離開時刪除自己的條目。主機從工作階段得知使用者，永不從主體得知，並會移除沒有續期的條目。

`GET /admin/api/sync/<id>` 開啟 WebSocket。主機**必須**檢查其 `Origin`。訊息為 JSON，`path` 是表單欄位的名稱，而接收方**必須**忽略不認識的類型：

| 方向 | 訊息 | 意思 |
| --- | --- | --- |
| 雙向 | `{ "type": "focus", "path" }` | 使用者進入了某欄位 |
| 雙向 | `{ "type": "blur", "path" }` | 使用者離開了它。如來自主機，沒有 `path` 的 `clearAll: true` 表示該使用者的所有欄位 |
| 雙向 | `{ "type": "op", "path", "value", "hlc", "opId" }` | 未儲存的值。以最大的 `hlc` 為準 |
| 往主機 | `{ "type": "sync" }` | 要求快照 |
| 來自主機 | `{ "type": "snapshot", "ops": [] }` | 所有未儲存的值，每個的形式如 `op` |
| 來自主機 | `{ "type": "reset", "entries": [] }` | 有人未儲存便離開。每個條目有 `path`，連同 `value` 及 `hlc`，或以 `baseline: true` 表示已儲存的值 |
| 來自主機 | `{ "type": "saved" }` | 頁面已儲存。目前的值成為新的基準 |

主機在轉送的訊息加入 `userId`，並在 `focus` 及 `op` 加入 `userName`。`hlc` 是按時間排序的文字：`<milliseconds>.<counter>.<user id>`。主機**可**另以其他訊息類型合併長文字。

傳送 `x-cms-editor-page-id`（13.2）的頁面不會自行開啟 socket。這由主機的用戶端負責，並按 `name` 配對輸入欄。以另一名稱提交的輸入欄，在 `data-cms-sync-path` 說明其欄位。

## 14. 編輯、建立及閱讀檢視

*模組：Editor views。* 插件可就其已批准的頁面類型取代主機的編輯器。這些呼叫需要已授予的 `trusted-ui`。

| Manifest 欄位 | 請求 |
| --- | --- |
| `editViews` | `POST /__plugin/edit`，連同 `mode: "edit"`。沒有 `newViews` 時亦處理建立 |
| `newViews` | `POST /__plugin/edit`，連同 `mode: "new"` |
| `readViews` | `POST /__plugin/read` |

`/__plugin/edit` 的請求主體：

```ts
{
  mode: "new" | "edit",
  action: string,                 // 表單必須提交至此
  backHref: string,
  language: string, uiLocale: string, uiDirection: "ltr" | "rtl",
  pageType: string,
  page: {
    id: number | "", uuid: string,  // 新頁面的兩者均為空白
    name: string, slug: string, pageType: string,
    weight: number, start: string | null, end: string | null,
    timezone: string | null, editors: string | null,
    lect: string                  // 以 JSON 編碼
  },
  versions: { id: number, created_at: string, action: string }[],
  flash?: string, errors?: string[]
}
```

`/__plugin/read` 收到相同的內容，但以 `editHref` 取代 `mode` 及 `action`。

回應是 13.2 所述的片段或用戶端檢視。插件以 `404` 表示不處理。不論是不處理、錯誤或無法使用的回應，主機都**必須**改用自己的檢視，令編輯者永不會被拒諸門外。

表單提交至主機上的 `action`。由主機儲存它。插件不會自行寫入該頁面。

**頁面欄位**：`name`、`slug`、`weight`、`start`、`end`、`timezone`、`page_type`、`page_id`、`editors`、`tag_ids`（可重複）、`language`、`return_to`。`action` 選擇操作，一般儲存時為空白，或為 `publish`。

**內容欄位**：

| 欄位名稱 | 寫入至 |
| --- | --- |
| `@date` | 屬性 `date` |
| `*venue` | 指標 `venue` |
| `.title\|en` | `title.en` |
| `.speakers[0]@email` | 可重複欄位項目的屬性 |
| `.speakers[0].name\|en` | 可重複欄位項目的多語欄位 |
| `.speakers[0]*company` | 可重複欄位項目的指標 |
| `.days[0].slots[1]@time` | 巢狀的可重複欄位 |
| `#0.body\|en` | 區塊 0 的欄位 |

在表單中，可重複欄位最多巢狀兩層。沒有語言後綴時，值會寫入表單的 `language`。雙底線是名稱的一部分，因此 `.link__label|en` 會寫入 `link__label.en`。主機按 8.4 的規則把提交的內容合併到已儲存的 lect。因此顯示可重複欄位的表單，**必須**提交其所有項目。

## 15. 錯誤、限制及重試

### 15.1 錯誤格式

來自 `/__cms` 的每個錯誤都是 JSON，並有固定的、可供機器讀取的代碼：

```json
{ "error": "code", "message": "Optional text for people" }
```

用戶端**必須**根據狀態碼及 `error` 分支處理，永不根據 `message`。它們**必須**按狀態碼處理未知的代碼。

| 狀態碼 | `error` | 意思 |
| --- | --- | --- |
| 400 | `invalid_body` | 並非預期的 JSON 形式 |
| 404 | `not_found` | 沒有這項記錄，或模組不受支援 |
| 413 | `body_too_large`，並附 `max_bytes` | 請求過大 |
| 413 | `batch_too_large`，並附 `max` | 項目過多 |
| 503 | `service_mutation_unavailable`、`audit_unavailable` | 主機無法完成或記錄該工作 |
| 503 | `regulated_writes_unavailable` | 主機的政策已暫停寫入 |

### 15.2 最低限額

符合規定的主機**必須**接受至少以下的大小。它**可**接受更多，但可移植的插件**不得**超出這些限額。

| 項目 | 限額 |
| --- | --- |
| Manifest | 256 KiB |
| 頁面清單 | 每次呼叫 500 個 |
| 批量建立、更新、刪除、發佈 | 100 個項目 |
| 批量清單 | 20 項查詢及 500 個頁面 |
| 複製、刪除下層頁面 | 每次呼叫 1000 個頁面，可繼續 |
| 每個頁面的標籤 | 5000 |
| 每次 ensure 呼叫的標籤 | 200 |
| 請求主體 | 25 MiB，另有說明者除外 |

### 15.3 重試

- 除 `429` 外，**不得**原封不動地重試得到 `4xx` 回應的請求。
- 寫入時如遇 `5xx` 或逾時，結果是**不明**的。寫入可能已經生效。插件在重複不具冪等性的寫入之前，**必須**先檢查。
- 可安全重複的有：讀取、`tags/ensure`、`taxonomies/ensure`、`PUT /state/:key`、`DELETE`、附有 `charge_id` 的收費，以及附有 `if_lect` 的更新。
- 不可盲目重複的有：沒有 `id` 的 `POST /pages`、`POST /pages/duplicate` 及 `POST /sequences/:key/next`。

## 16. 版本與擴充

這是協定版本 1。其演變規則如下：

- 同一版本內**可**加入新的選用欄位、標頭、錯誤代碼、路由及模組。接收方**必須**忽略不認識的欄位及標頭。
- 移除此處任何內容或改變其意思，均需要新版本。
- 私有的 manifest 欄位**應**以 `x-` 後接供應商名稱開頭，例如 `x-acme-theme`。私有路由**應**位於 `/__cms/x/<vendor>/` 或 `/__plugin/x/<vendor>/` 之下。

### 16.1 插件說明其版本

Manifest 欄位 `protocolVersion` 是正整數，指明插件所用的協定版本。沒有此欄位即表示 1。

- 主機**不得**執行其版本不受支援的插件。它**應**告知管理員或營運者原因。
- 主機執行插件時，**必須**使用該插件所宣告的版本，即使主機亦支援較新的版本。
- 並非正整數的值會令 manifest 無效。

### 16.2 主機說明其版本

`GET /__cms/protocol` 需要 4.5 的標頭，並回應：

```json
{ "version": 1, "modules": ["core", "hooks", "state"] }
```

`version` 是主機支援的最高版本。`modules` 列出此部署目前可提供的模組。此版本定義的名稱有：

`core`、`enrollment`、`hooks`、`publishing`、`admin-ui`、`editor-views`、`state`、`sequences`、`files`、`limits`、`credits`、`audit-holds`，以及供遵從 9.12 的主機使用的 `uuids`。

- 主機**必須**只列出已實作的模組，並且**必須**一律列出 `core`。
- 已列出的模組仍可能需要批准。例如 `files` 並沒有說明此插件可使用哪些前綴。
- 插件**必須**忽略不認識的名稱。
- 早於此路由的主機回應 `404`。此時插件**必須**假設為版本 1，並把各模組視為不明，而非不存在。

## 17. 安全考慮

**對主機而言**

- *伺服器端請求偽造*：插件網址是管理員的輸入。每次呼叫都應採用 4.1，並在可行時於 DNS 解析後再檢查。
- *最小權限*：每次請求都要檢查已宣告**及**已批准的範圍。
- *冒用身分*：沒有 6.2 的綁定，插件便可藉提供另一插件的 id 而取得其批准。
- *程式碼改變*：如不固定雜湊值，批准資源一次便等於批准該插件日後在該處提供的一切。
- *不受信任的標記*：把所有插件 HTML、範本輸出及標頭視為不受信任，即使來自受信任的插件亦然。要預期已清理的 HTML 再次解析時會改變，並且永不讓插件 HTML 看到 CSP nonce（13.3）。
- *存於插件的規則*：甚麼須保持私隱，不可取決於插件是否在線或是否誠實。保存其規則的副本，沒有副本便拒絕發佈，並在放寬標示前詢問管理員（5.7）。
- *資料最小化*：預設遮蔽個人資料，並在 hook 中傳送識別碼而非內容。已標示欄位亦不應納入搜尋（8.6），而發佈目標只應收到已為它批准的內容（12.1）。
- *已批准資源以外的指令碼*：在主機的 origin 上回傳插件位元組的每一條其他路由，都是執行未經批准指令碼的途徑。對所有這些路由採用 13.1 及 13.4。
- *偽造的管理員動作*：插件頁面毋須指令碼便可冒充管理員行事：一個經偽裝的按鈕就能把表單提交至主機路由。批准須要求 6.3 的證明，任何其他給予存取權的路由亦然，例如使用者、角色及設定：新的管理員可以批准該插件。對刪除資料或降低其保護的路由，亦應如此。JSON 主體不是證明，因為主機的指令碼可能把 JSON 提交至它在頁面中找到的網址。已批准的指令碼可以讀取任何後台頁面，因此這不能限制它。
- *憑聲稱收費*：插件可在 `x-acting-user-id` 指明任何使用者。只向經 token 證明的使用者收費（10.6）。

**對插件而言**

- 先檢查密鑰，才做任何其他事，包括在解析 `x-cms-user` 之前。
- 把各租戶分開。每個快取、佇列及已儲存的記錄都以租戶 id 劃分。
- 永不以輸入決定主機網址，並且永不帶著配對密鑰跟隨重新導向。
- 永不回傳已儲存的設定或憑證，即使是對設定它的主機亦然。
- 在每個後台動作檢查權限。導覽項目是否可見並不是存取控制。
- 公開端點需要自己的簽署，並以配對密鑰以外的金鑰製作。
- 把憑證存放在插件平台的密鑰庫，而非主機狀態或頁面內容。

擁有 `trusted-ui`、已批准資源或 `writeTypes: ["*"]` 的插件可造成很大損害。主機**應**在批准之時清楚說明這一點。

## 附錄 A：最小插件

一個完整的 server-only 插件，採用標準網絡 API。它經主機 API 讀取及更新每個新活動，為其加上標記。

```js
const MANIFEST = {
  id: 'labeler',
  name: 'Labeler',
  version: '1.0.0',
  protocolVersion: 1,
  trustLevel: 'server-only',
  hooks: ['create'],
  contentTypes: { writeTypes: ['event'] },
};

function sameSecret(a, b) {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < y.length; i += 1) diff |= (x[i] ?? 0) ^ y[i];
  return diff === 0;
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname === '/__plugin/manifest') return Response.json(MANIFEST);
    if (pathname !== '/__plugin/hooks/create' || request.method !== 'POST') {
      return new Response('not found', { status: 404 });
    }

    if (!env.PLUGIN_SECRET) return new Response('not configured', { status: 500 });
    if (!sameSecret(request.headers.get('x-plugin-secret') ?? '', env.PLUGIN_SECRET)) {
      return new Response('forbidden', { status: 403 });
    }

    const headers = {
      'content-type': 'application/json',
      'x-plugin-id': MANIFEST.id,
      'x-plugin-secret': env.PLUGIN_SECRET,
    };
    const { pages } = await request.json();
    for (const { id, page_type: type } of pages) {
      if (type !== 'event') continue;
      const response = await fetch(`${env.CMS_URL}/__cms/pages/${id}`, {
        method: 'PATCH',
        headers,
        redirect: 'manual',
        body: JSON.stringify({ lect: { label: 'new' }, version_action: 'labeled' }),
      });
      if (!response.ok) return new Response('update failed', { status: 502 });
    }
    return new Response(null, { status: 204 });
  },
};
```

執行方法：部署它，在主機上註冊其網址，把所產生的密鑰儲存為 `PLUGIN_SECRET`，把主機的正規 origin 儲存為 `CMS_URL`，批准對 `event` 的寫入權，然後啟用它。它只訂閱 `create`，因此它自己的更新不會再次觸發它。

## 附錄 B：實作檢查清單

**核心主機**

- [ ] 在大小限制內取得並驗證 manifest（5, 5.10）
- [ ] 拒絕內部的插件網址，並且不跟隨重新導向（4.1）
- [ ] 為每個插件建立一個密鑰，並以固定時間比較（4.2）
- [ ] 綁定 manifest 的 id，並把 id 有變的插件下線（6.2）
- [ ] 儲存批准，並在每次請求時檢查（6.3）
- [ ] 只接受附有插件頁面永不會收到的證明的批准（6.3）
- [ ] 如有點數功能，只向經 acting token 證明的使用者收費（10.6）
- [ ] 拒絕需要不受支援版本的插件，並提供 `/protocol`（16）
- [ ] 以所述的錯誤代碼實作第 9 節的所有路由
- [ ] 如列出 `uuids`，凡使用 id 之處都接受並提供 uuid（9.12）
- [ ] 遵從核心協定，包括其測試向量（8）
- [ ] 寫回遮蔽值時保留已儲存的值（8.5）
- [ ] 拒絕會洩露已標示欄位的篩選及搜尋（8.6）
- [ ] 如提供電郵查找，必定有其獨立的批准、限額及日誌（8.7）
- [ ] 只在按類型批准後，並只向可看到的使用者，顯示真實的聯絡資料（8.8）
- [ ] 只在獲批准後把使用者的電郵地址傳送給插件，並永不傳送多人共用的地址（8.9）
- [ ] 不執行任何未經批准的插件指令碼，不論其類型或路徑（13.1, 13.4）
- [ ] 不讓插件範本及 HTML 得到其 CSP nonce（13.3）
- [ ] 如有後台介面，提供插件頁面所用的主機頁面、動作、圖示及共用範本（13.7, 13.8）
- [ ] 忽略其後台以外的 `return_to`，以及並非自己所寫的查詢文字（13.7）
- [ ] 按自己保存的插件規則副本發佈，並拒絕沒有副本的類型（5.7）
- [ ] 只在管理員批准後才放寬或移除私隱標示（5.7）
- [ ] 只向發佈目標傳送已批准的頁面類型，並遮蔽聯絡資料（12.1）
- [ ] 對沒有的模組回應 `404`（3）

**核心插件**

- [ ] 提供有效的公開 manifest，不含密鑰，並有 `protocolVersion`（5, 16.1）
- [ ] 拒絕沒有有效密鑰的所有其他 `/__plugin` 路由請求（4.3）
- [ ] 從同一份記錄得出租戶、密鑰及主機網址（4.3）
- [ ] 只登記已列出的 origin，並且永不回傳設定（7.2, 7.4）
- [ ] 不跟隨來自主機的重新導向（4.1）
- [ ] 為已登入使用者服務時送回 `acting_token`（4.6）
- [ ] 清楚處理 `forbidden_page_type` 及缺少的模組（3, 6.3）
- [ ] 查看 `200` 批量回應中每個項目的 `errors`（9.6）
- [ ] 在列出 `uuids` 的主機上，以 uuid 識別頁面及標籤（9.12）
- [ ] 忽略初始填入的空項目（8.3）
- [ ] 把寫入逾時視為結果不明（15.3）
- [ ] 只使用此處所列的主機路徑及共用範本（13.7, 13.8），並且沒有在線狀態時仍可運作（13.9）
- [ ] 把已遮蔽的姓名或電郵地址視為不屬於任何人，並拒絕取決於它的決定（8.9）

## 附錄 C：參考主機說明

*僅供參考。* 以下描述 Worker CMS，並非要求。

- 它在 Cloudflare Workers 上執行，並使用 D1。協定並不需要這兩者。
- 其實作指南為 [plugin-api.md](../plugin-api.md)。插件從何處載入範本，載於 [plugin-view-loading.md](../plugin-view-loading.md)。
- 它在任何情況下都遮蔽 `x-cms-user` 中的 `name`；`email` 亦會遮蔽，除非已批准 `identity:email`（8.9）。使用子帳戶的人共用一個地址，因此他們的地址保持遮蔽。
- 它只支援協定版本 1。需要較新版本的插件會保持無法使用，原因會寫入主機的日誌。
- 它把 manifest 快取約 60 秒，插件呼叫在 15 秒後逾時。
- 它把插件規則的副本（5.7）保存在 `plugin_type_rules`。第一份副本取自當時所提供的 manifest。放寬標示的批准位於 Admin → Plugins → Page types。
- 它支援貨幣 `credit` 及 `diamond`。
- 其批准證明（6.3）是表單欄位 `_cms_form` 或標頭 `X-CMS-Form-Token`。`/admin/plugins-manage`、`/admin/users`、`/admin/roles`、`/admin/settings`、`/admin/erasure` 及 `/admin/audit/classes` 之下的所有變更都需要它。指令碼從 `GET /admin/plugins-manage/proposals` 的該回應標頭讀取它。它在整個工作階段內有效。
- 獲准使用者（8.6）擁有 `pii:reveal` 權限。每個使用者每小時可經一個插件對已標示欄位進行 600 次搜尋。
- 它容許每個插件每小時進行 300 次電郵查找（8.7），而該插件的每個已登入使用者另有 300 次。
- 它按欄位名稱遮蔽電郵地址、電話號碼及其旁邊的姓名，並按標示遮蔽已標示欄位。只有已標示欄位不納入搜尋。表單設定不會按名稱遮蔽：即以 `label_` 開頭者，例如 `label_email`，以及開關 `require_email`。
- 發佈批准位於 Plugins 之下，在該插件的頁面類型畫面。
- 在遮蔽聯絡資料之處，它亦遮蔽儲存在旁邊的姓名，例如 `first_name`。
- `batch-weight`（13.7）接受 5000 項更新。刪除動作一律返回後台首頁。它為通知簽署，只供該通知所屬的使用者觀看。
- 其樣式表以 Tailwind 建立，只包含其自身畫面所用的 class。
- 在線狀態條目（13.9）如 10 分鐘沒有續期便會終止。長文字以 Yjs 經 `text-sync` 及 `text-update` 訊息合併。
- 它亦接受列於 `assets`、位於 `/assets/sections/` 之下的已編譯 section 範本。可移植的插件應提供 Liquid section。
- 除了 `submissionTypes`（5.7）所列類型的記錄外，它仍會匯入每項 `id` 為負數的記錄，不論其類型為何。
- 它列出 `uuids`，並由計時工作替換已儲存指標內的 id（9.12），每次最多 10 個頁面。看過所有頁面後，會在一天後重新開始。若插件已停用或沒有回應，它便無法得知 `uuids: true`，因此該插件的頁面類型須等候。可使用所有類型的插件會令所有類型等候。主機的日誌會列出這些類型及插件。它不會替換舊版本或垃圾桶內的 id。
