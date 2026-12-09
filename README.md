# ActOnce – AI Agent Duplicate Action Prevention System

**ActOnce** prevents AI agents and automated workflows from accidentally executing duplicate payments or sending duplicate emails—even when tool-call IDs drift, network responses are lost, or requests race concurrently.

## Key Features

- **Welcome Screen & Module Navigation**:
  - Dedicated **Payments** and **Email** workspaces with a **Back to Home** button that preserves all state, records, and Gmail OAuth connections.
- **Intelligent Duplicate Payment Detection**:
  - **Idempotency & Concurrency Control**: Exact `action_id` deduplication, payload tamper rejection, and PostgreSQL lease-based locking.
  - **Optional Order ID Protection**: Rejects duplicate Order IDs (`DUPLICATE_ORDER_ID`) while allowing optional Order IDs.
  - **Universal Product Identification** (`src/lib/actonce/product-nlp.ts`): Extracts syntactic head nouns, strips brand/model/unit noise, and normalizes product categories (e.g., `"Dell Laptop"` and `"Lenovo ThinkPad"` → `"laptop"`, while `"Laptop"` and `"Laptop Bag"` remain distinct).
  - **Human Confirmation Gate**: Pauses matching core-product + rate payments (`ITEM_RATE_MATCH`) with full details of the previous payment before allowing approval or blocking.
- **Intelligent Email Duplicate Detection & Real Gmail Sending**:
  - **Universal Email NLP** (`src/lib/actonce/email-nlp.ts`): Extracts sender, recipient, semantic purpose, normalized dates/times/timezones, and contextual entity IDs (`INV-101` vs `INV-102`).
  - **Google OAuth 2.0 & Gmail API** (`src/lib/actonce/gmail.server.ts`): Connects with minimum `gmail.send` + `userinfo.email` scopes, refreshes expired tokens automatically, constructs RFC 2822 MIME messages, and sends real emails via `users.messages.send`.
  - **Continue / Block Permission Flow**: Idempotent approval (`Continue`) sends once and records the Gmail message ID; `Block` cancels without calling Gmail.
  - **Multi-Schedule Follow-Ups**: Send an email immediately and schedule multiple follow-up dates/times.

## Tech Stack

- **Frontend**: React 19, TanStack Start / Router, Tailwind CSS, Lucide Icons
- **Backend**: TypeScript, TanStack Server Functions, PostgreSQL (`pg` / `@electric-sql/pglite`)
- **Email Delivery**: Google OAuth 2.0 + Gmail API (`users.messages.send`)

## TrueFoundry AI Gateway & Agentic Architecture

ActOnce integrates **TrueFoundry AI Gateway** (`src/lib/actonce/truefoundry.server.ts`) as the centralized model access layer and orchestrates three specialized agents (`src/lib/actonce/agents.server.ts`):

1. **Payment Protection Agent**: Classifies core product categories (e.g., `Dell Laptop` & `Lenovo Laptop` → `laptop`), checks amounts/pending/uncertain transactions, and returns structured risk assessments.
2. **Email Duplicate Detection Agent**: Compares sender, recipient, semantic purpose, dates/times, and entities (invoices/transaction IDs) to flag true duplicates while avoiding false positives.
3. **Intelligent Email Scheduler Agent**: Supports `SCHEDULED`, `SENDING`, `SENT`, `FAILED`, and `CANCELLED` states, editing/cancelling scheduled emails, duplicate checks before scheduling, and duplicate rechecks before Gmail execution.
4. **MCP Server** (`src/lib/actonce/mcp-server.ts`): Exposes controlled ActOnce tools via Model Context Protocol (JSON-RPC 2.0) with Zod input validation and optional `ACTONCE_MCP_TOKEN` authorization.

### TrueFoundry Environment Variables

```powershell
$env:TFY_GATEWAY_BASE_URL="https://gateway.truefoundry.ai"
$env:TFY_API_TOKEN="your-truefoundry-api-token"
$env:TFY_MODEL="openai-main/gpt-4o-mini"
$env:ACTONCE_MCP_TOKEN="optional-mcp-bearer-token"
```

## Local Setup (Windows PowerShell)

1. **Install dependencies:**
   ```powershell
   npm install
   ```

2. **Run database migrations:**
   ```powershell
   npm run db:migrate
   ```

3. **Configure Google OAuth 2.0 (optional, for real Gmail sending):**
   - Create a Web Application OAuth Client ID in Google Cloud Console with Authorized redirect URI `http://localhost:8080/` and enable the **Gmail API**.
   - Set environment variables in PowerShell:
     ```powershell
     $env:GOOGLE_CLIENT_ID="your-client-id.apps.googleusercontent.com"
     $env:GOOGLE_CLIENT_SECRET="your-client-secret"
     ```

4. **Start the development server:**
   ```powershell
   .\node_modules\.bin\vite.cmd dev --host 0.0.0.0 --port 8080
   ```
   Open `http://localhost:8080/` in your browser.

## Running Tests & Typecheck

```powershell
node --experimental-strip-types --test src/lib/actonce/gmail.test.ts src/lib/actonce/email-nlp.test.ts src/lib/actonce/product-nlp.test.ts src/lib/actonce/canon.test.ts
npm run typecheck
```
