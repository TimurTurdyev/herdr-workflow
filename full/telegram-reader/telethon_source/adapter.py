# Only the bounded file request uses the current sender directly.
import asyncio
import base64
import hashlib
import json
import logging
import math
import re
from dataclasses import dataclass
from datetime import datetime, timezone

import telethon
from telethon import TelegramClient, errors, utils
from telethon.errors import FileReferenceExpiredError, RPCError
from telethon.tl import functions, types

TELETHON = "1.45.0"
EXPORT_FILE_TIMEOUT = 15
SKIP_FILE = object()
FILE_UNAVAILABLE = (errors.FileReferenceEmptyError, errors.FileReferenceInvalidError, errors.FileIdInvalidError,
                    errors.FileMigrateError, errors.LocationInvalidError, errors.FilerefUpgradeNeededError,
                    errors.TimedOutError, errors.TimeoutError, asyncio.TimeoutError)
SCAN = 300
PAGE = 100
MAX_PAGES = 3
MAX_NEIGHBORS = 10
MAX_TEXT = 4096
MAX_NAME = 128
SERVICE_NOTIFICATIONS = 777000
NO_NAME = "(no name)"
FIRST_FOLDER = 2

READ_REQUESTS = (
    functions.users.GetUsersRequest,
    functions.users.GetFullUserRequest,
    functions.messages.GetChatsRequest,
    functions.channels.GetChannelsRequest,
    functions.messages.GetHistoryRequest,
    functions.messages.GetMessagesRequest,
    functions.channels.GetMessagesRequest,
    functions.messages.GetDialogFiltersRequest,
    functions.messages.GetDialogsRequest,
)

CHAT_ID = re.compile(r"^-?[1-9][0-9]{0,18}$")
HISTORY_TYPES = (types.messages.Messages, types.messages.MessagesSlice, types.messages.ChannelMessages)


class Closed(Exception):
    pass


# The owner's client doesn't fit: the text is fixed and safe to show.
class Unfit(RuntimeError):
    pass


# Telegram's answer doesn't fit the request: the whole operation fails.
class Confused(Exception):
    pass


@dataclass
class Dialog:
    id: str
    kind: str  # "private" | "group"
    peer: object
    title: str
    channel: object = None


# Every logger of the client is base_logger.getChild(module): the base and all its children must be off.
def _silent(loggers):
    probe = loggers["telegram-reader"]
    base = probe.parent
    prefix = "" if base is logging.root else base.name + "."
    family = [probe, base, *loggers.values(),
              *(lg for name, lg in logging.Logger.manager.loggerDict.items() if name.startswith(prefix) and isinstance(lg, logging.Logger))]
    return all(isinstance(lg, logging.Logger) and not lg.isEnabledFor(logging.CRITICAL) for lg in family)


def check_client(client):
    if telethon.__version__ != TELETHON:
        raise Unfit(f"Telethon {TELETHON} is required")
    if not isinstance(client, TelegramClient):
        raise Unfit("a TelegramClient is required")
    if client.flood_sleep_threshold != 0 or getattr(client, "_request_retries", None) != 0:
        raise Unfit("the client must be created with flood_sleep_threshold=0 and request_retries=0")
    # A Telethon warning goes to the service's stderr, which is the MCP client's; a silenced base_logger makes no record.
    loggers = getattr(client, "_log", None)
    if not isinstance(loggers, dict) or not _silent(loggers):
        raise Unfit("the client must be created with a base_logger set above CRITICAL")


def parse_chat(chat):
    if not isinstance(chat, str) or not CHAT_ID.match(chat):
        raise Closed()
    raw, cls = utils.resolve_id(int(chat))
    peer = cls(raw)
    if utils.get_peer_id(peer) != int(chat):
        raise Closed()
    return peer, raw


def marked(peer):
    if isinstance(peer, (types.PeerUser, types.PeerChat, types.PeerChannel)):
        return utils.get_peer_id(peer)
    return None


# Self and *FromMessage peers never add a chat to a folder but still exclude one.
def input_marked(p, me, strict):
    if isinstance(p, types.InputPeerUser):
        return p.user_id
    if isinstance(p, types.InputPeerChat):
        return utils.get_peer_id(types.PeerChat(p.chat_id))
    if isinstance(p, types.InputPeerChannel):
        return utils.get_peer_id(types.PeerChannel(p.channel_id))
    if strict:
        return None
    if isinstance(p, types.InputPeerSelf):
        return me
    if isinstance(p, types.InputPeerUserFromMessage):
        return p.user_id
    if isinstance(p, types.InputPeerChannelFromMessage):
        return utils.get_peer_id(types.PeerChannel(p.channel_id))
    raise Confused()


def group_open(c):
    if isinstance(c, types.Chat):
        return not (c.left or c.deactivated or c.migrated_to is not None or c.noforwards)
    if isinstance(c, types.Channel):
        return bool(c.megagroup) and not (c.broadcast or c.gigagroup or c.monoforum or c.noforwards or c.left or c.min or c.restriction_reason)
    return False


def chat_marked(c):
    if isinstance(c, (types.Chat, types.ChatForbidden)):
        return utils.get_peer_id(types.PeerChat(c.id))
    if isinstance(c, (types.Channel, types.ChannelForbidden)):
        return utils.get_peer_id(types.PeerChannel(c.id))
    return None


def ms(date):
    if not isinstance(date, datetime) or date.tzinfo is None:
        raise Confused()
    t = int(date.timestamp()) * 1000
    if t <= 0:
        raise Confused()
    return t


# Stops one code point past the limit so the Reader still marks the text as cut.
def cut(text, units):
    if len(text.encode("utf-16-le")) <= units * 2:
        return text
    out, n = [], 0
    for ch in text:
        if n > units:
            break
        out.append(ch)
        n += 2 if ord(ch) > 0xFFFF else 1
    return "".join(out)


def person(u):
    if not isinstance(u, types.User) or u.deleted:
        return NO_NAME
    name = " ".join(x for x in (u.first_name, u.last_name) if x)
    return cut(name, MAX_NAME) if name.strip() else NO_NAME


def ttl_media(media):
    return getattr(media, "ttl_seconds", None) is not None


def attachment(media):
    if media is None or isinstance(media, (types.MessageMediaEmpty, types.MessageMediaWebPage)):
        return None
    if isinstance(media, types.MessageMediaPhoto):
        return "photo"
    if isinstance(media, types.MessageMediaDocument):
        if media.voice:
            return "voice"
        if media.round or media.video:
            return "video"
        doc = media.document
        for a in getattr(doc, "attributes", None) or []:
            if isinstance(a, (types.DocumentAttributeAnimated, types.DocumentAttributeCustomEmoji)):
                return "other"
            if isinstance(a, types.DocumentAttributeSticker):
                return "sticker"
            if isinstance(a, types.DocumentAttributeAudio):
                return "voice" if a.voice else "audio"
            if isinstance(a, types.DocumentAttributeVideo):
                return "video"
        return "document"
    return "other"


INLINE_LIMIT = 256 * 1024
CHUNK = 1024 * 1024


def _filename(doc):
    names = [a.file_name for a in doc.attributes if isinstance(a, types.DocumentAttributeFilename)]
    if not names:
        return "document.bin"
    if len(names) == 1 and re.fullmatch(r"[^/\\\x00-\x1f\x7f]{1,255}", names[0]):
        return names[0]
    return None


def _digest(fields):
    return hashlib.sha256(json.dumps(fields, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def _photo(media):
    photo = media.photo
    if not isinstance(photo, types.Photo):
        return None
    sizes = []
    for item in photo.sizes:
        if isinstance(item, types.PhotoSize):
            n = item.size
        elif isinstance(item, types.PhotoSizeProgressive) and item.sizes and all(type(v) is int and v > 0 for v in item.sizes):
            n = max(item.sizes)
        else:
            continue
        if type(n) is int and n > 0 and item.w > 0 and item.h > 0 and re.fullmatch("[a-z]", item.type):
            sizes.append((item.w * item.h, n, item.type))
    if not sizes:
        return None
    _, size, thumb = max(sizes)
    return photo, size, "photo.jpg", thumb


def _file(rec, msg, media):
    kind = rec.get("attachment", {}).get("kind")
    if media and kind == "photo":
        return _photo(msg.media)
    if kind == "document" or media and kind in ("voice", "audio", "video"):
        doc = msg.media.document
        if isinstance(doc, types.Document):
            if any(isinstance(a, (types.DocumentAttributeAnimated, types.DocumentAttributeCustomEmoji,
                                  types.DocumentAttributeSticker)) for a in doc.attributes):
                return None
            return doc, doc.size, _filename(doc), ""


def _archive_record(rec, msg, media=False):
    edit = ms(msg.edit_date) if msg.edit_date else 0
    key = None
    file = _file(rec, msg, media)
    if file:
        obj, size, name, thumb = file
        key = _digest([obj.id, size, name] if not thumb else ["photo", obj.id, size, thumb])
    signature = _digest([rec["chat_id"], rec["id"], rec["date"], rec["author"]["id"], edit,
                         msg.message, rec.get("reply_to"), bool(rec.get("fwd_from")), rec.get("attachment"), key])
    return dict(rec, edit=edit, document=key, signature=signature)


class TelethonSource:
    def __init__(self, client, me):
        self.client = client
        self.me = me
        self.me_id = me.id
        self.export_chat = None

    @classmethod
    async def open(cls, client):
        check_client(client)
        me = await client(functions.users.GetUsersRequest([types.InputUserSelf()]))
        if not isinstance(me, list) or len(me) != 1 or not isinstance(me[0], types.User) or not me[0].is_self or me[0].bot:
            raise Unfit("the client is not an authorized user account")
        return cls(client, me[0])

    @property
    def account(self):
        return str(self.me_id)

    async def _rpc(self, request):
        if not isinstance(request, READ_REQUESTS):
            raise Confused()
        return await self.client(request)

    # get_input_entity(int) mixes up users and channels with the same raw id and may go to the network.
    def _input(self, peer, cls):
        try:
            inp = self.client.session.get_input_entity(peer)
        except (ValueError, TypeError, KeyError):
            inp = None
        if not isinstance(inp, cls):
            raise Closed()
        own = inp.user_id if isinstance(inp, types.InputPeerUser) else inp.channel_id
        if own != (peer.user_id if isinstance(peer, types.PeerUser) else peer.channel_id):
            raise Closed()
        return inp

    @staticmethod
    def _one(items, raw, cls):
        found = [x for x in items if isinstance(x, cls) and x.id == raw]
        if len(found) != 1:
            raise Closed()
        return found[0]

    async def dialog(self, chat):
        if self.export_chat is not None and chat != self.export_chat:
            raise Closed()
        peer, raw = parse_chat(chat)
        try:
            if isinstance(peer, types.PeerUser):
                if raw in (self.me_id, SERVICE_NOTIFICATIONS):
                    raise Closed()
                inp = self._input(peer, types.InputPeerUser)
                full = await self._rpc(functions.users.GetFullUserRequest(types.InputUser(inp.user_id, inp.access_hash)))
                u = self._one(full.users, raw, types.User)
                fu = full.full_user
                if not isinstance(fu, types.UserFull) or fu.id != raw:
                    raise Closed()
                if u.is_self or u.bot or u.support or fu.noforwards_my_enabled or fu.noforwards_peer_enabled:
                    raise Closed()
                return Dialog(chat, "private", inp, person(u))
            if isinstance(peer, types.PeerChat):
                res = await self._rpc(functions.messages.GetChatsRequest([raw]))
                c = self._one(res.chats, raw, types.Chat)
                if not group_open(c):
                    raise Closed()
                return Dialog(chat, "group", types.InputPeerChat(raw), cut(c.title or NO_NAME, MAX_NAME))
            inp = self._input(peer, types.InputPeerChannel)
            channel = types.InputChannel(inp.channel_id, inp.access_hash)
            res = await self._rpc(functions.channels.GetChannelsRequest([channel]))
            c = self._one(res.chats, raw, types.Channel)
            if not group_open(c):
                raise Closed()
            return Dialog(chat, "group", inp, cut(c.title or NO_NAME, MAX_NAME), channel)
        except RPCError as e:
            # Flood waits and server errors are failures, not a closed chat.
            if e.code in (400, 403, 406):
                raise Closed() from None
            raise

    def _author(self, d, m, users, chats):
        fid = m.from_id
        if d.kind == "private":
            other = int(d.id)
            if fid is None:
                aid = self.me_id if m.out else other
            elif isinstance(fid, types.PeerUser) and fid.user_id in (self.me_id, other):
                aid = fid.user_id
            else:
                return None
            if (aid == self.me_id) != bool(m.out):
                return None
            if aid == self.me_id:
                return str(aid), person(self.me)
            return str(aid), d.title if d.title else NO_NAME
        if isinstance(fid, types.PeerUser):
            if m.out and fid.user_id != self.me_id:
                return None
            u = self.me if fid.user_id == self.me_id else users.get(fid.user_id)
            return str(fid.user_id), person(u)
        if isinstance(fid, types.PeerChannel):
            mid = utils.get_peer_id(fid)
            c = chats.get(mid)
            title = cut(c.title, MAX_NAME) if isinstance(c, types.Channel) and c.title else NO_NAME
            return str(mid), title
        return None

    def record(self, d, m, users, chats):
        if not isinstance(m, types.Message) or isinstance(m, types.MessageService):
            return None
        if marked(m.peer_id) != int(d.id):
            raise Confused()
        if m.noforwards or m.ttl_period or ttl_media(m.media) or m.restriction_reason:
            return None
        who = self._author(d, m, users, chats)
        if who is None:
            return None
        rec = {"chat_id": d.id, "id": m.id, "date": ms(m.date), "author": {"id": who[0], "name": who[1]}}
        rec["text"] = cut(m.message, MAX_TEXT) if isinstance(m.message, str) and m.message else None
        # Where a forward came from stays closed: only the fact goes out.
        if m.fwd_from is not None:
            rec["fwd_from"] = rec["fwd_content"] = True
        r = m.reply_to
        if (isinstance(r, types.MessageReplyHeader) and r.reply_to_msg_id and r.reply_from is None and not r.reply_to_scheduled
                and (r.reply_to_peer_id is None or marked(r.reply_to_peer_id) == int(d.id))):
            rec["reply_to"] = {"chat_id": d.id, "id": r.reply_to_msg_id}
        kind = attachment(m.media)
        if kind:
            rec["attachment"] = {"kind": kind}
        if m.edit_date is not None and not m.edit_hide:
            rec["edited"] = True
        return rec

    @staticmethod
    def _names(res):
        users = {u.id: u for u in getattr(res, "users", []) if isinstance(u, types.User)}
        chats = {utils.get_peer_id(c): c for c in getattr(res, "chats", []) if isinstance(c, (types.Channel, types.Chat))}
        return users, chats

    async def _history(self, d, **kw):
        req = dict(offset_id=0, offset_date=None, add_offset=0, limit=PAGE, max_id=0, min_id=0, hash=0)
        req.update(kw)
        res = await self._rpc(functions.messages.GetHistoryRequest(peer=d.peer, **req))
        if not isinstance(res, HISTORY_TYPES):
            raise Confused()
        for m in res.messages:
            if not isinstance(m, types.MessageEmpty) and marked(m.peer_id) != int(d.id):
                raise Confused()
        self._still_open(d, res)
        return res

    # The group as the answer with the messages shows it: a ban set while reading closes the chat.
    @staticmethod
    def _still_open(d, res):
        if d.kind != "group":
            return
        mine = [c for c in getattr(res, "chats", None) or [] if chat_marked(c) == int(d.id)]
        if any(not group_open(c) for c in mine):
            raise Closed()
        if not mine and any(not isinstance(m, types.MessageEmpty) for m in res.messages):
            raise Closed()

    # A personal chat's ban lives in UserFull, not in the answer: it is asked again before anything is given out.
    async def _confirm(self, d):
        if d.kind == "private":
            again = await self.dialog(d.id)
            if again.kind != "private":
                raise Closed()

    # Newest first through [since, until). A short slice is not the end of history, so only an empty page,
    # a full Messages answer or id 1 end it; past SCAN messages or MAX_PAGES requests the scan says it was cut.
    async def _scan(self, d, since, until, want, *, archive=False, before=None):
        out, seen, pages, last = [], 0, 0, before
        offset_id = before or 0
        while True:
            if seen >= SCAN or pages >= MAX_PAGES:
                return out, False, True, last
            date = datetime.fromtimestamp(math.ceil(until / 1000), tz=timezone.utc) if offset_id == 0 else None
            res = await self._history(d, offset_id=offset_id, offset_date=date, limit=min(PAGE, SCAN - seen))
            pages += 1
            msgs = res.messages
            if not msgs:
                return out, False, False, None
            users, chats = self._names(res)
            for m in msgs:
                if last is not None and m.id >= last:
                    raise Confused()
                last = m.id
                if isinstance(m, types.MessageEmpty):
                    continue
                t = ms(m.date)
                if t >= until:
                    continue
                if t < since:
                    return out, True, False, None
                rec = self.record(d, m, users, chats)
                if rec is not None:
                    out.append(_archive_record(rec, m, self.export_chat is not None) if archive else rec)
                if want is not None and len(out) > want:
                    return out, False, False, out[want - 1]["id"]
            seen += len(msgs)
            if isinstance(res, types.messages.Messages) or last <= 1:
                return out, False, False, None
            offset_id = last

    async def archive_page(self, chat, since, until, limit, before):
        d = await self.dialog(chat)
        out, _, _, cursor = await self._scan(d, since, until, limit, archive=True, before=before)
        await self._confirm(d)
        return {"messages": list(reversed(out[:limit])), "more": cursor is not None, "next": cursor}

    async def _verified(self, chat, ids):
        d = await self.dialog(chat)
        if not ids:
            return []
        want = [types.InputMessageID(mid) for mid in ids]
        req = (functions.channels.GetMessagesRequest(d.channel, want) if d.channel else
               functions.messages.GetMessagesRequest(want))
        res = await self._rpc(req)
        if not isinstance(res, HISTORY_TYPES):
            raise Confused()
        self._still_open(d, res)
        users, chats = self._names(res)
        result = []
        seen = set()
        for m in res.messages:
            if m.id not in ids or m.id in seen:
                raise Confused()
            seen.add(m.id)
            rec = self.record(d, m, users, chats)
            if rec is not None:
                result.append((_archive_record(rec, m, self.export_chat is not None), m))
        await self._confirm(d)
        return sorted(result, key=lambda x: (x[0]["date"], x[0]["id"]))

    async def verify(self, chat, ids):
        return {"messages": [r for r, _ in await self._verified(chat, ids)]}

    async def document(self, chat, mid, signature, offset=0, maximum=INLINE_LIMIT, *, hashes=False):
        async def original():
            rows = await self._verified(chat, [mid])
            if not rows or rows[0][0]["signature"] != signature or not rows[0][0].get("document"):
                raise Closed()
            return rows[0]

        rec, msg = await original()
        doc, size, name, thumb = _file(rec, msg, self.export_chat is not None)
        result = {"status": "unavailable", "reason": "refused" if name else "name"}
        if name and size > 0 and doc.dc_id > 0 and doc.dc_id != self.client.session.dc_id:
            result["reason"] = "other_dc"
        if not (0 <= offset < max(size, 1) and (hashes or offset % CHUNK == 0) and 0 < maximum <= 256 * CHUNK):
            raise Confused()
        if hashes and self.export_chat != chat:
            raise Closed()
        if size > maximum:
            result = {"status": "too_large"}
        elif (name and size > 0 and doc.dc_id > 0 and
              doc.dc_id == self.client.session.dc_id and doc.file_reference):
            location_type = types.InputPhotoFileLocation if thumb else types.InputDocumentFileLocation
            location = location_type(doc.id, doc.access_hash, doc.file_reference, thumb)
            limit = INLINE_LIMIT if size <= INLINE_LIMIT else CHUNK
            if hashes:
                request = functions.upload.GetFileHashesRequest(location, offset)
            else:
                request = functions.upload.GetFileRequest(location, offset, limit, cdn_supported=False)
            try:
                # The high-level client can migrate on a DC error even with retries set to zero.
                pending = self.client._sender.send(request)
                if self.export_chat is None:
                    answer = await pending
                else:
                    answer = await asyncio.wait_for(pending, EXPORT_FILE_TIMEOUT)
                    if isinstance(answer, types.upload.FileCdnRedirect):
                        answer = SKIP_FILE
            except FileReferenceExpiredError:
                answer = SKIP_FILE
            except FILE_UNAVAILABLE:
                if self.export_chat is None:
                    raise
                answer = SKIP_FILE
            if hashes and isinstance(answer, list):
                spans = []
                pos = offset
                for block in answer[:128]:
                    if not (isinstance(block, types.FileHash) and block.offset == pos and
                            0 < block.limit <= CHUNK and pos + block.limit <= size and len(block.hash) == 32):
                        break
                    spans.append([pos, block.limit, block.hash.hex()])
                    pos += block.limit
                if spans:
                    result = dict(status="hashes", name=name, size=size, spans=spans)
            elif not hashes and answer is not SKIP_FILE:
                if not isinstance(answer, types.upload.File) or len(answer.bytes) != min(limit, size - offset):
                    raise Confused()
                result = {"status": "saved", "name": name, "size": size,
                          "hash": hashlib.sha256(answer.bytes).hexdigest(),
                          "data": base64.b64encode(answer.bytes).decode("ascii")}
                if size > INLINE_LIMIT:
                    result.update(status="chunk", offset=offset)
        await original()
        return {"chat_id": chat, "id": mid, "signature": signature, "document": rec["document"], "file": result}

    async def chats(self, ids):
        out = []
        for chat in ids:
            try:
                d = await self.dialog(chat)
            except Closed:
                continue
            out.append({"id": d.id, "title": d.title, "type": d.kind})
        return out

    async def history(self, chat, since, until, limit):
        d = await self.dialog(chat)
        out, older, short, _ = await self._scan(d, since, until, limit)
        await self._confirm(d)
        return {"messages": list(reversed(out[:limit])), "more": older or short or len(out) > limit}

    # Matching is the Reader's, on the text the model would see.
    async def search(self, chat, since, until):
        d = await self.dialog(chat)
        out, _older, short, _ = await self._scan(d, since, until, None)
        await self._confirm(d)
        return {"messages": list(reversed(out)), "more": short}

    async def context(self, chat, message, neighbors):
        if not isinstance(neighbors, int) or not 0 <= neighbors <= MAX_NEIGHBORS or not isinstance(message, int) or message < 1:
            raise Confused()
        d = await self.dialog(chat)
        ids = [types.InputMessageID(message)]
        if d.channel is not None:
            res = await self._rpc(functions.channels.GetMessagesRequest(d.channel, ids))
        else:
            res = await self._rpc(functions.messages.GetMessagesRequest(ids))
        if not isinstance(res, HISTORY_TYPES):
            raise Confused()
        hit = [m for m in res.messages if not isinstance(m, types.MessageEmpty) and m.id == message]
        # Personal chats and basic groups share one numbering per account: the same number may be another chat's.
        if len(hit) != 1 or marked(hit[0].peer_id) != int(d.id):
            return {"messages": [], "more": False}
        self._still_open(d, res)
        users, chats = self._names(res)
        anchor = self.record(d, hit[0], users, chats)
        if anchor is None:
            return {"messages": [], "more": False}
        around, more = [], False
        if neighbors:
            for side in (self._older, self._newer):
                found, whole = await side(d, message, neighbors)
                more = more or not whole
                for m, users, chats in found:
                    rec = self.record(d, m, users, chats)
                    if rec is not None:
                        around.append(rec)
        await self._confirm(d)
        return {"messages": sorted([anchor, *around], key=lambda r: r["id"]), "more": more}

    # Up to n nearest raw messages on one side, hidden ones included so they aren't replaced; whole=False if some may be missing.
    async def _older(self, d, message, n):
        got, offset = [], message
        for _ in range(MAX_PAGES):
            res = await self._history(d, offset_id=offset, limit=n - len(got))
            users, chats = self._names(res)
            page = [m for m in res.messages if not isinstance(m, types.MessageEmpty) and m.id < offset]
            if not page:
                return got, True
            page.sort(key=lambda m: -m.id)
            got += [(m, users, chats) for m in page[:n - len(got)]]
            offset = page[-1].id
            if len(got) >= n or isinstance(res, types.messages.Messages) or offset <= 1:
                return got, True
        return got, False

    # A page asked around the anchor only bounds the newer side: its own gaps can't be seen. So the side is read again
    # newest first from that bound down to the anchor, as history is, and whole only if nothing was left between or above.
    async def _newer(self, d, message, n):
        res = await self._history(d, offset_id=message + 1, add_offset=-n, limit=n, min_id=message)
        ids = [m.id for m in res.messages if not isinstance(m, types.MessageEmpty) and m.id > message]
        found, closed = {}, False
        if ids:
            offset = max(ids) + 1
            for _ in range(MAX_PAGES):
                res = await self._history(d, offset_id=offset, min_id=message, limit=n)
                users, chats = self._names(res)
                page = [m for m in res.messages if not isinstance(m, types.MessageEmpty) and message < m.id < offset]
                if not page:
                    closed = True
                    break
                for m in page:
                    found[m.id] = (m, users, chats)
                offset = min(m.id for m in page)
                if offset == message + 1:
                    closed = True
                    break
        near = [found[i] for i in sorted(found)[:n]]
        if not closed and ids:
            return near, False
        if len(near) >= n:
            return near, True
        res = await self._history(d, limit=1)
        top = [m.id for m in res.messages if not isinstance(m, types.MessageEmpty)]
        return near, not top or top[0] <= max(found, default=message)

    # Categories (contacts, groups...) don't add chats: only pinned and included peers do.
    async def folder_chats(self, folder):
        if not isinstance(folder, int) or folder < FIRST_FOLDER:
            raise Closed()
        res = await self._rpc(functions.messages.GetDialogFiltersRequest())
        filters = getattr(res, "filters", None)
        if not isinstance(filters, list):
            raise Confused()
        found = [f for f in filters if getattr(f, "id", None) == folder]
        if len(found) != 1 or not isinstance(found[0], (types.DialogFilter, types.DialogFilterChatlist)):
            raise Closed()
        f = found[0]
        excluded = {input_marked(p, self.me_id, False) for p in getattr(f, "exclude_peers", None) or []}
        out = []
        for p in [*(f.pinned_peers or []), *(f.include_peers or [])]:
            pid = input_marked(p, self.me_id, True)
            if pid is None or pid in excluded or pid in (self.me_id, SERVICE_NOTIFICATIONS) or str(pid) in out:
                continue
            out.append(str(pid))
        # Only chats that pass the same checks as any read stay in the folder.
        return [c["id"] for c in await self.chats(out)]


def _dialog_rows(res, owner):
    users = {u.id: u for u in res.users if isinstance(u, types.User)}
    groups = {utils.get_peer_id(c): c for c in res.chats}
    for dlg in res.dialogs:
        pid = marked(getattr(dlg, "peer", None))
        if pid is None or pid == owner:
            continue
        if isinstance(dlg.peer, types.PeerUser):
            u = users.get(dlg.peer.user_id)
            if not u or u.is_self or u.bot or u.support or u.id == SERVICE_NOTIFICATIONS:
                continue
            yield {"id": str(pid), "type": "private", "title": person(u)}, u
        elif group_open(c := groups.get(pid)):
            yield {"id": str(pid), "type": "group", "title": cut(c.title or NO_NAME, MAX_NAME)}, c


async def _dialogs(src, cursor=None):
    date, mid, peer = cursor or (None, 0, types.InputPeerEmpty())
    res = await src._rpc(functions.messages.GetDialogsRequest(
        offset_date=date, offset_id=mid, offset_peer=peer, limit=PAGE, hash=0,
        exclude_pinned=True if cursor else None))
    if not isinstance(res, (types.messages.Dialogs, types.messages.DialogsSlice)):
        raise Confused()
    return res


def _next_dialog(res):
    # Pinned dialogs and messages need not be in the same order.
    dates = {(marked(getattr(m, "peer_id", None)), m.id): getattr(m, "date", None) for m in res.messages}
    entities = {utils.get_peer_id(x): x for x in (*res.users, *res.chats)}
    for d in reversed(res.dialogs):
        if not isinstance(d, types.Dialog) or d.pinned:
            continue
        pid = marked(d.peer)
        date = dates.get((pid, d.top_message))
        if pid is None or not date or not d.top_message or pid not in entities:
            continue
        try:
            peer = utils.get_input_peer(entities[pid])
        except TypeError:
            continue
        return (date, d.top_message, peer), (pid, d.top_message)
    return None, None


class DialogPages:
    def __init__(self, src):
        self.src = src
        self.rows = {}
        self.cursor = None
        self.seen = set()
        self.more = True
        self.incomplete = False

    async def load(self):
        res = await _dialogs(self.src, self.cursor)
        added = []
        for row, entity in _dialog_rows(res, self.src.me_id):
            if row["id"] in self.rows:
                continue
            names = [getattr(entity, "username", None)]
            names.extend(u.username for u in getattr(entity, "usernames", None) or [] if u.active)
            row["handles"] = tuple(dict.fromkeys(n for n in names if n and re.fullmatch("[a-zA-Z0-9_]+", n)))
            if row["type"] == "group":
                row["title"] = entity.title or NO_NAME
            elif not entity.deleted:
                row["title"] = " ".join(x for x in (entity.first_name, entity.last_name) if x) or NO_NAME
            self.rows[row["id"]] = row
            added.append(row)
        self.more = False
        if isinstance(res, types.messages.Dialogs) or res.count <= len(res.dialogs):
            return added
        if not res.dialogs:
            self.incomplete = self.cursor is None
            return added
        cursor, key = _next_dialog(res)
        if cursor is None and self.cursor is None and all(getattr(d, "pinned", False) for d in res.dialogs):
            cursor = (None, 0, types.InputPeerEmpty())
        if cursor is None or key in self.seen:
            self.incomplete = True
            return added
        self.seen.add(key)
        self.cursor = cursor
        self.more = True
        return added


async def catalog(client, *, include_folders=True):
    src = await TelethonSource.open(client)
    res = await _dialogs(src)
    chats = [row for row, _ in _dialog_rows(res, src.me_id)]
    incomplete = isinstance(res, types.messages.DialogsSlice) and res.count > len(res.dialogs)
    if not include_folders:
        return {"account": src.account, "incomplete": incomplete, "chats": chats}
    folders = []
    res = await src._rpc(functions.messages.GetDialogFiltersRequest())
    for f in getattr(res, "filters", None) or []:
        if not isinstance(f, (types.DialogFilter, types.DialogFilterChatlist)) or f.id < FIRST_FOLDER:
            continue
        title = f.title.text if isinstance(f.title, types.TextWithEntities) else str(f.title)
        try:
            members = await src.folder_chats(f.id)
        except (Closed, Confused):
            members = []
        folders.append({"id": f.id, "title": cut(title, MAX_NAME), "chats": members})
    return {"account": src.account, "incomplete": incomplete, "chats": chats, "folders": folders}
