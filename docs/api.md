# API 規格

本文件記錄後端已實作的 API。所有回應皆帶 `Cache-Control: no-store`。

## 共用規則

- 房間代碼 `[code]` 會自動去掉空白並轉成大寫。格式不合法或房間不存在都回 `404`。
- 題目 `[id]` 必須是 UUID，且屬於網址上的房間。格式不合法、不存在、屬於其他房間都回 `404`。
- `x-vote-token`：每台裝置在每個房間產生的隨機投票代號，僅接受 16 到 128 碼的英文字母、數字、`_` 或 `-`。後端會先做 SHA-256，再傳給資料庫函式。
- `x-owner-key`：房主金鑰。放進 Header 而不是查詢參數，避免出現在存取紀錄。沒帶、空白或與雜湊不符都回 `403`。
- 錯誤回應格式：`{ "error": "<代碼>" }`。

## 狀態碼對照

| HTTP | `error` | 說明 |
|---|---|---|
| `400` | `invalid_vote_token` | `x-vote-token` 缺失或格式錯誤 |
| `400` | `invalid_input` | JSON 無法解析、答案不是 `yes` 或 `no`，或資料庫 `23514` |
| `403` | `forbidden` | 房主金鑰缺失或錯誤，或資料庫 `42501` |
| `404` | `not_found` | 房間不存在、題目不存在，或題目不屬於該房間 |
| `409` | `already_voted` | 同一題已投過，不能改答案或重複投票 |
| `409` | `revealed` | 題目已揭曉，不能投票 |
| `409` | `room_closed` | 房間已關閉，不能投票或揭曉未揭曉題目 |
| `409` | `full` | 此題投票人數已達上限 |
| `409` | `not_enough` | 票數少於 3 票，不能揭曉 |
| `500` | `internal_error` | 未預期的伺服器或資料庫錯誤 |

## 端點

### `POST /api/rooms`

建立分帳房間（`bill`）或匿名投票房間（`signal`）。寫入多張表透過資料庫函式 `public.create_room` 在單一交易內完成。

- 回傳房主金鑰 `ownerKey`，**只在建房當下回傳一次**；資料庫僅存 SHA-256 雜湊。
- 上限：成員 2 到 200 人（匿名投票與有題目的分帳房至少 3 人）、品項最多 100 筆、題目最多 20 題。
- 分帳房 `expectedTotal` 省略時預設等於 `members.length`；有填時必須相等。`payerIndex` 為 0-based 名單索引。
- 分帳房每個成員可選填 `roundUp`（布林值，預設 `false`），代表被捨去時是否改為無條件進位。付款人一律強制為 `false`。畫面上「差額處理」選「補到沒有缺額」或「被捨去的人都多付」時，由前端先算好每個人，後端只存結果。
- 題目支援啟用中的 `templateId` 或自訂 `text`（1 到 40 字），兩者互斥。門檻支援 `requiredVotes` 或 `thresholdPct`（1 到 100 整數，無條件進位）二選一；選模板且省略門檻時套用模板預設門檻。
- 匿名投票房不能帶 `members`、`items`、`payerIndex`、`serviceFeePct`、`payment`，`questions` 至少 1 題。
- 付款資訊 `payment` 須同時包含 3 碼數字 `bankCode` 與 4 到 20 碼數字 `account`，或省略／傳 `null`。
- `serviceFeePct` 為 `0` 到 `100`，最多兩位小數，省略時預設 `0`。

Request Body 範例（`bill`）：

```json
{
  "type": "bill",
  "name": "週五聚餐",
  "members": [{ "name": "小明" }, { "name": "小華", "roundUp": true }, { "name": "小美" }],
  "payerIndex": 0,
  "items": [
    { "name": "飲料", "price": 180, "splitMode": "ratio", "weights": [4, 1, 1] }
  ],
  "serviceFeePct": 10,
  "payment": { "bankCode": "812", "account": "1234567890" },
  "questions": [{ "templateId": "20000000-0000-0000-0000-000000000001", "thresholdPct": 60 }]
}
```

Request Body 範例（`signal`）：

```json
{
  "type": "signal",
  "name": "匿名投票房",
  "expectedTotal": 6,
  "questions": [
    { "templateId": "20000000-0000-0000-0000-000000000001" },
    { "text": "要續攤嗎", "requiredVotes": 4 }
  ]
}
```

- 成功回應（`201`）：

```json
{
  "room": {
    "code": "K7M2QX",
    "name": "週五聚餐",
    "type": "bill",
    "status": "open"
  },
  "ownerKey": "<僅此一次回傳的房主金鑰>"
}
```

- 常見錯誤：`400`（`invalid_input`，含停用或不存在的題目模板、欄位違規）、`500`（`internal_error`，含代碼重試用盡）

### `GET /api/templates`

取得建房頁可用的啟用中題目模板，任何人皆可呼叫，無須登入或金鑰。

- 固定依 `sort_order`、`key` 遞增排序。
- 只回傳啟用中的模板；不含台詞，也不含 `key`、`isActive`、`sortOrder` 等管理用欄位。
- 沒有啟用中的模板時回傳空陣列 `{ "templates": [] }`。
- 成功回應（`200`）：

```json
{
  "templates": [
    {
      "id": "10000000-0000-0000-0000-000000000001",
      "text": "該散了嗎",
      "defaultThresholdPct": 50
    }
  ]
}
```

- 常見錯誤：`500`（`internal_error`）

### `GET /api/rooms/[code]`

讀取房間狀態、題目清單與自己的答案。房間類型為 `bill` 時會額外回傳 `bill` 帳單欄位（`signal` 房間不含 `bill`）。

- 選填 Header：`x-vote-token`（未帶時 `myAnswer` 一律為 `null`；有帶但格式錯誤回 `400`）
- 成功回應（`200`）：

```json
{
  "room": {
    "code": "K7M2QX",
    "name": "匿名投票房",
    "type": "signal",
    "status": "open"
  },
  "questions": [
    {
      "id": "10000000-0000-0000-0000-000000000001",
      "text": "該散了嗎",
      "status": "voting",
      "myAnswer": "yes"
    },
    {
      "id": "10000000-0000-0000-0000-000000000002",
      "text": "要續攤嗎",
      "status": "revealed",
      "outcome": "passed",
      "closingText": "那就續攤吧",
      "myAnswer": null
    }
  ]
}
```

- `room.type` 為 `"bill"` 時額外包含（品項 `shares` 為未進位到整數前的實際份額，最多兩位小數；`members[].roundUp` 為儲存的無條件進位設定，`canRoundUp` 為該成員是否符合被捨去且非付款人）：

```json
{
  "bill": {
    "members": [
      { "id": "30000000-0000-0000-0000-000000000001", "name": "A", "isPayer": true, "roundUp": false, "canRoundUp": false, "paidAt": null, "amount": 132 }
    ],
    "items": [
      {
        "id": "40000000-0000-0000-0000-000000000001",
        "name": "飲料",
        "price": 180,
        "splitMode": "ratio",
        "shares": { "30000000-0000-0000-0000-000000000001": 120 },
        "weights": { "30000000-0000-0000-0000-000000000001": 4 }
      }
    ],
    "payerMemberId": "30000000-0000-0000-0000-000000000001",
    "serviceFeePct": 10,
    "payment": { "bankCode": "812", "account": "1234567890" },
    "subtotal": 180,
    "serviceFee": 18,
    "total": 198
  }
}
```

- 雙盲約束：不包含 `ownerKeyHash`、`expectedTotal`、`requiredVotes`、`turnout`、`yes`/`no` 人數或投票時間。`voting` 狀態不含 `outcome` 與 `closingText`。
- 房間已關閉時仍回 `200`，`room.status` 為 `"closed"`。

### `PUT /api/rooms/[code]/questions/[id]/vote`

送出自己對該題的回覆。同一題投過就不能再改答案或取消，重送回 `409`（`already_voted`），不覆蓋原本的答案。

- 必填 Header：`x-vote-token`
- Body：`{ "answer": "yes" | "no" }`
- 成功回應（`200`）：`{ "status": "ok", "myAnswer": "yes" }`
- 常見錯誤：`400`、`404`、`409`（`already_voted`、`room_closed`、`revealed`、`full`）

### `GET /api/rooms/[code]/manage`

房主讀取房間與題目狀態。揭曉前每題回 `turnout`（已投人數）與自己的答案，揭曉後只回結果、台詞與自己的答案，不含任何人數。

- 必填 Header：`x-owner-key`
- 選填 Header：`x-vote-token`（未帶時 `myAnswer` 一律為 `null`；有帶但格式錯誤回 `400`）
- 成功回應（`200`）：

```json
{
  "room": {
    "code": "K7M2QX",
    "name": "匿名投票房",
    "type": "signal",
    "status": "open"
  },
  "questions": [
    {
      "id": "10000000-0000-0000-0000-000000000001",
      "text": "該散了嗎",
      "status": "voting",
      "turnout": 3,
      "myAnswer": "yes"
    },
    {
      "id": "10000000-0000-0000-0000-000000000002",
      "text": "要續攤嗎",
      "status": "revealed",
      "outcome": "passed",
      "closingText": "那就續攤吧",
      "myAnswer": null
    }
  ]
}
```

- 雙盲約束：不包含 `expectedTotal`、`requiredVotes`、`yes`/`no` 人數或他人的答案。揭曉後的題目不含 `turnout`。
- 房間類型為 `"bill"` 時額外回傳與 `GET /api/rooms/[code]` 相同結構的 `bill` 欄位（含每人負擔金額、付款人標記 `isPayer` 與已收款時間 `paidAt`）。`"signal"` 房間不含 `bill`。
- 常見錯誤：`400`、`403`、`404`

### `POST /api/rooms/[code]/manage/questions/[id]/reveal`

房主揭曉題目。重複揭曉會回原本的結果與台詞，不會改變。

揭曉成功後，伺服器會透過 Supabase Realtime 廣播頻道 `room:<code>` 送出事件 `revealed`，內容為空物件 `{}`（不包含票數、結果或台詞）。前端收到後需重新呼叫 `GET /api/rooms/[code]` 或 `GET /api/rooms/[code]/manage` 取得最新狀態。廣播採 best-effort，若發送失敗仍會回傳 `200` 與已寫入的揭曉結果。

- 必填 Header：`x-owner-key`
- 成功回應（`200`）：

```json
{
  "outcome": "passed",
  "closingText": "可以散了"
}
```

- 雙盲約束：不包含票數、總人數或揭曉時間。
- 常見錯誤：`403`、`404`、`409`（`not_enough`、`room_closed`）

### `POST /api/rooms/[code]/manage/close`

房主關閉房間。關閉後仍可讀取帳單與狀態，但不能再投票或揭曉未揭曉題目。重複關閉具等冪性，不會覆蓋原本的 `closedAt`。

- 必填 Header：`x-owner-key`
- 成功回應（`200`）：

```json
{
  "status": "closed",
  "closedAt": "2026-12-20T13:00:00.000Z"
}
```

- 常見錯誤：`403`、`404`

### `PATCH /api/rooms/[code]/manage/members/[id]`

房主勾選或取消某位成員已收到款項。

- 必填 Header：`x-owner-key`
- Body：`{ "paid": boolean }`
- 成功回應（`200`）：

```json
{
  "id": "30000000-0000-0000-0000-000000000002",
  "name": "B",
  "paidAt": "2026-12-20T13:05:00.000Z"
}
```

- `paid` 為 `false` 時 `paidAt` 為 `null`。
- 常見錯誤：`400`、`403`、`404`（成員不存在、格式錯誤或不屬於該房間）

## 後台端點（`/api/admin/*`）

後台端點皆透過 `@supabase/ssr` 讀取登入 cookie，以管理員自己的登入狀態呼叫資料庫。未登入回 `401`（`unauthorized`），已登入但非管理員回 `403`（`forbidden`）。若 session token 於請求中刷新，回應會附帶更新後的 `Set-Cookie` 與防快取標頭。

- 額外錯誤碼：`401 unauthorized`（未登入）、`409 conflict`（資料庫唯一鍵衝突，例如題目模板 `key` 重複）

### `GET /api/admin/templates`

列出全部題目模板（包含停用中），依 `sortOrder`、`key` 遞增排序。

- 成功回應（`200`）：

```json
{
  "templates": [
    {
      "id": "10000000-0000-0000-0000-000000000001",
      "key": "end",
      "text": "該散了嗎",
      "defaultThresholdPct": 50,
      "isActive": true,
      "sortOrder": 1
    }
  ]
}
```

### `POST /api/admin/templates`

新增題目模板。

- Body：`{ "key": "a-z0-9_ (1-30)", "text": "1-40 字", "defaultThresholdPct": 50, "isActive": true, "sortOrder": 0 }`（`defaultThresholdPct` 為 `1-100` 整數；後三欄選填，不接受未知欄位）
- 成功回應（`201`）：`{ "template": { ... } }`
- 常見錯誤：`400`、`401`、`403`、`409`（`conflict`，`key` 重複）

### `PATCH /api/admin/templates/[id]`

編輯題目模板、設預設門檻或啟用／停用。至少需帶入一個欄位。

- Body：`key`、`text`、`defaultThresholdPct`、`isActive`、`sortOrder`（皆選填，不接受未知欄位）
- 成功回應（`200`）：`{ "template": { ... } }`
- 常見錯誤：`400`、`401`、`403`、`404`、`409`（`conflict`，`key` 重複）

### `GET /api/admin/phrases`

列出全部台詞（包含停用中）。

- 選填 Query：`templateId`（UUID 或 `"null"` 代表通用台詞）、`outcome`（`"passed" | "failed"`）
- 成功回應（`200`）：

```json
{
  "phrases": [
    {
      "id": "20000000-0000-0000-0000-000000000001",
      "templateId": "10000000-0000-0000-0000-000000000001",
      "outcome": "passed",
      "text": "可以散了",
      "isActive": true
    }
  ]
}
```

- 常見錯誤：`400`（篩選參數格式錯誤）、`401`、`403`

### `POST /api/admin/phrases`

新增成立或不成立的台詞。

- Body：`{ "templateId": "UUID | null", "outcome": "passed" | "failed", "text": "1-60 字", "isActive": true }`（`templateId` 預設 `null`，`isActive` 預設 `true`，不接受未知欄位）
- 成功回應（`201`）：`{ "phrase": { ... } }`
- 常見錯誤：`400`（含不存在的 `templateId`）、`401`、`403`

### `PATCH /api/admin/phrases/[id]`

編輯台詞或啟用／停用。至少需帶入一個欄位。

- Body：`templateId`（可為 `null` 代表通用台詞）、`outcome`、`text`、`isActive`（皆選填，不接受未知欄位）
- 成功回應（`200`）：`{ "phrase": { ... } }`
- 常見錯誤：`400`（含不存在的 `templateId`）、`401`、`403`、`404`

### `DELETE /api/admin/phrases/[id]`

刪除台詞。

- 成功回應（`200`）：`{ "status": "ok", "id": "..." }`
- 常見錯誤：`401`、`403`、`404`

### `GET /api/admin/rooms`

列出全部房間與狀態，不含票數與房主金鑰雜湊。

- 成功回應（`200`）：

```json
{
  "rooms": [
    {
      "id": "30000000-0000-0000-0000-000000000001",
      "code": "K7M2QX",
      "name": "聚餐分帳",
      "type": "bill",
      "status": "open",
      "expectedTotal": 5,
      "memberCount": 5,
      "questionCount": 2,
      "revealedCount": 1,
      "createdAt": "2026-12-20T10:00:00Z",
      "closedAt": null
    }
  ]
}
```

- 常見錯誤：`401`、`403`

### `POST /api/admin/rooms/[id]/close`

手動關閉房間。重複關閉會保持原本的關閉時間並回 `200`。

- 成功回應（`200`）：`{ "status": "ok", "id": "...", "roomStatus": "closed" }`
- 常見錯誤：`401`、`403`、`404`

### `DELETE /api/admin/rooms/[id]`

刪除房間（連同成員、品項、題目與投票一併刪除）。

- 成功回應（`200`）：`{ "status": "ok", "id": "..." }`
- 常見錯誤：`401`、`403`、`404`

### `GET /api/admin/stats`

讀取後台數據摘要，不含票數。`passRate` 與 `avgSecondsToReveal` 僅統計已揭曉題目，無已揭曉題目時為 `null`。

- 成功回應（`200`）：

```json
{
  "billRooms": 3,
  "signalRooms": 2,
  "questions": [
    {
      "templateId": "10000000-0000-0000-0000-000000000001",
      "text": "該散了嗎",
      "uses": 5,
      "revealed": 4,
      "passRate": 0.75,
      "avgSecondsToReveal": 180
    }
  ]
}
```

- 常見錯誤：`401`、`403`
