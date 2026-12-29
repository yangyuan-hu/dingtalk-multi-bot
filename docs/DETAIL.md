# DingTalk multi-bot

Connect several DingTalk internal robots at once. Each robot has its own workspace, session and persona.

## Features

- Receives robot messages over DingTalk **Stream mode** (a WebSocket long connection), with no public callback URL.
- One plugin manages many robots, each with its own AppKey / AppSecret, enable switch and run state.
- Each robot selects a DSH workspace and an existing session in that workspace. Leave the session empty to create a dedicated session per DingTalk sender (`senderStaffId` / `senderUserid` / `senderId`, etc.) by default, so users never share conversation history; set session scope to shared to restore the previous single-session behavior. A fixed existing session is always used as configured.
- Each robot has its own persona and optional extra guard rules, injected as an agent-scoped system prompt section and limited to the session bound to that robot.
- Built-in confidentiality rules are always active: config files, robot lists, AppKey/AppSecret, local paths, credentials and internal details are never disclosed in DingTalk; config questions are refused and redirected to the DSH sidebar. Outbound replies matching sensitive patterns are also blocked.
- Supports text, image, file and mixed rich-text messages: downloads media via `POST /v1.0/robot/messageFiles/download`, stores it through DSH's attachment service (`ctx.attachments`), and submits `image` / `file` content blocks with the turn.
- Per-robot limits for single attachment size (default 20 MB, max 50 MB) and attachment count per message (default 10, max 20).
- Replies use the inbound message's `sessionWebhook` first and fall back to the DingTalk OpenAPI when the webhook has expired or fails.
- Assistant-produced images and files are uploaded via `POST /v1.0/robot/messageFiles/upload` and sent back to DingTalk (`sampleImageMsg` for images, `file` for other attachments).
- Messages for one robot are processed serially so one session is not written concurrently.

## Usage

1. Create an internal robot in the DingTalk Open Platform, enable **Stream mode**, and note its Client ID (AppKey) and Client Secret (AppSecret).
2. Open **DingTalk robots** in the sidebar and choose **Add robot**.
3. Fill in the name, AppKey and AppSecret, pick a workspace and session (or let the plugin create one), write the persona, and save.
4. Send a text, image or file message (including mixed rich text) mentioning the robot in DingTalk. The first message creates or opens the session, and the answer is sent back to DingTalk.

## Configuration

Robot records live in the current profile's plugin config. AppSecrets live only in the DSH credential store under `dingtalk-multi/<robot id>` and never in plugin config.

## Limitations

- Images support PNG / JPEG / WebP / GIF; other formats are stored as file attachments. Individual attachment failures are reported inline while the rest of the message is still processed.
- Voice messages submit their built-in recognition text; video messages are not supported.
- DingTalk Stream events are acknowledged before the session write, so a message being processed during a crash is not replayed automatically.
- When several robots share one session, the persona of the robot that handled the latest message wins. Prefer one dedicated session per robot.
- Approvals and questions raised inside a session stay in DSH's own UI; the DingTalk side waits until the configured timeout and then receives a timeout notice.
