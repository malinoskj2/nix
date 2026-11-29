import argparse
import json
import os
import re
import secrets
import socketserver
import sys
import threading
import time
import urllib.error
import urllib.request

AGENT = re.compile(r"^[a-z][a-z0-9-]{0,31}$")
DOMAIN = re.compile(r"^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$")
ADDRESS = re.compile(r"^[a-z0-9!#$%&'*+/=?^_`{|}~.-]{1,64}@([a-z0-9.-]{1,253})$")
GRANT_ID = re.compile(r"^[0-9a-f]{12}$")
EMAIL_ID = re.compile(r"^[A-Za-z0-9_-]{1,255}$")
MAX_LINE = 512 * 1024
MAX_TEXT = 256 * 1024
MAX_SUBJECT = 300
MAX_RECIPIENTS = 10
MAX_LIST = 50
MAX_TTL = 7 * 86400
MAX_REQUESTS = 4
READ_DEADLINE = 10
IDLE_TIMEOUT = 60
SESSION_TTL = 600
FASTMAIL_AUTHSERV = ".messagingengine.com"
USING = ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail", "urn:ietf:params:jmap:submission"]


LOG = None


class Refused(Exception):
    pass


def log(**record):
    out = LOG or sys.stdout
    record = {"ts": round(time.time(), 3), **record}
    out.write(json.dumps(record, separators=(",", ":")) + "\n")
    out.flush()


def clip(text, n=200):
    return re.sub(r"[\r\n\t]+", " ", str(text or ""))[:n]


def address(value):
    """A bare, lowercased email address, or Refused."""
    if not isinstance(value, str):
        raise Refused("an address must be a string")
    text = value.strip().lower()
    match = ADDRESS.match(text)
    if not match or not DOMAIN.match(match.group(1)):
        raise Refused(f"not a plain email address: {clip(value, 100)!r}")
    return text


def sender_pattern(value):
    """An address or @domain."""
    if isinstance(value, str) and value.startswith("@"):
        domain = value[1:].strip().lower()
        if not DOMAIN.match(domain):
            raise Refused(f"not a domain: {clip(value, 100)!r}")
        return "@" + domain
    return address(value)


def addresses_of(field):
    return [a["email"].lower() for a in field or [] if isinstance(a, dict) and isinstance(a.get("email"), str)]


def header_values(email, name):
    return [h.get("value", "") for h in email.get("headers") or [] if h.get("name", "").lower() == name.lower()]


def message_ids(text):
    return set(re.findall(r"<([^<>\s]+)>", text or ""))


def fastmail_auth_results(email):
    """Fastmail's own Authentication-Results: the first contiguous run of them, from its MX."""
    run, started = [], False
    for header in email.get("headers") or []:
        if header.get("name", "").lower() == "authentication-results":
            started = True
            value = header.get("value", "")
            authserv = value.strip().split(";", 1)[0].strip().lower()
            if not authserv.endswith(FASTMAIL_AUTHSERV):
                return []
            run.append(value)
        elif started:
            break
    return run


def authenticated(email, sender):
    domain = sender.rsplit("@", 1)[-1]
    for value in fastmail_auth_results(email):
        for method in re.split(r";", value):
            text = " ".join(method.split()).lower()
            m = re.match(r"dmarc=pass\b.*\bheader\.from=([a-z0-9.-]+)", text)
            if m and m.group(1) == domain:
                return True
            m = re.match(r"dkim=pass\b.*\bheader\.d=([a-z0-9.-]+)", text)
            if m and m.group(1) == domain:
                return True
    return False


def sender_matches(sender, patterns):
    for p in patterns:
        if p.startswith("@") and sender.endswith(p):
            return True
        if p == sender:
            return True
    return False


class Replies(dict):
    """Responses by call id, each the response of the method called; implicit ones go in extra."""

    def __init__(self):
        super().__init__()
        self.extra = []


class Jmap:
    def __init__(self, session_url, token_file, timeout=30):
        self.session_url = session_url
        self.token_file = token_file
        self.timeout = timeout
        self.session = None
        self.fetched = 0
        self.mailboxes = None
        self.lock = threading.Lock()

    def token(self):
        try:
            with open(self.token_file) as f:
                token = f.read().strip()
        except OSError:
            token = ""
        if not token:
            raise Refused(
                "the mail broker has no Fastmail token yet; the owner adds fastmail-token-agent with `secret add`"
            )
        return token

    def http(self, url, body=None):
        req = urllib.request.Request(
            url,
            data=json.dumps(body).encode() if body is not None else None,
            method="POST" if body is not None else "GET",
            headers={
                "Authorization": f"Bearer {self.token()}",
                "Content-Type": "application/json",
                "Accept": "application/json",
                "User-Agent": "agent-mail",
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as response:
                return json.loads(response.read())
        except urllib.error.HTTPError as error:
            raise Refused(f"Fastmail answered {error.code}") from None
        except (OSError, ValueError) as error:
            raise Refused(f"Fastmail is unreachable: {error}") from None

    def ensure(self):
        with self.lock:
            if self.session is None or time.time() - self.fetched > SESSION_TTL:
                session = self.http(self.session_url)
                account = (session.get("primaryAccounts") or {}).get("urn:ietf:params:jmap:mail")
                if not account or not session.get("apiUrl"):
                    raise Refused("Fastmail's JMAP session has no mail account")
                self.session = {"api": session["apiUrl"], "account": account}
                self.fetched = time.time()
                self.mailboxes = None
            return self.session

    def call(self, *calls):
        session = self.ensure()
        method_calls = [[name, {"accountId": session["account"], **args}, tag] for name, args, tag in calls]
        reply = self.http(session["api"], {"using": USING, "methodCalls": method_calls})
        expected = {tag: name for name, _, tag in calls}
        results = Replies()
        for name, args, tag in reply.get("methodResponses") or []:
            if tag in expected and tag not in results:
                # A call's own response comes first; implicit ones (RFC 8621 7.5) share its id and follow.
                if name == "error":
                    raise Refused(f"Fastmail refused a request: {args.get('type')}")
                if name != expected[tag]:
                    raise Refused(f"Fastmail answered {expected[tag]} with {name}")
                results[tag] = args
            else:
                results.extra.append((name, args, tag))
        missing = [tag for tag in expected if tag not in results]
        if missing:
            raise Refused(f"Fastmail's reply is missing {', '.join(expected[t] for t in missing)}")
        return results

    def roles(self):
        if self.mailboxes is None:
            listed = self.call(("Mailbox/get", {"properties": ["role"]}, "m"))["m"].get("list", [])
            self.mailboxes = {m["role"]: m["id"] for m in listed if m.get("role")}
            for role in ("drafts", "sent"):
                if role not in self.mailboxes:
                    raise Refused(f"the account has no {role} mailbox")
        return self.mailboxes


class State:
    """Grants and send history, kept in one JSON file."""

    def __init__(self, path):
        self.path = path
        self.lock = threading.RLock()
        try:
            with open(path) as f:
                data = json.load(f)
        except (OSError, ValueError):
            data = {}
        self.grants = data.get("grants", {})
        self.sends = data.get("sends", [])
        # A send still pending at load was cut off mid-submission: it may have gone out.
        for record in self.sends:
            if record.get("status") == "pending":
                record["status"] = "uncertain"

    def save(self):
        now = time.time()
        self.grants = {k: g for k, g in self.grants.items() if g["expires"] > now - 30 * 86400}
        self.sends = [s for s in self.sends if s["ts"] > now - 86400]
        tmp = self.path + ".tmp"
        with open(tmp, "w") as f:
            json.dump({"grants": self.grants, "sends": self.sends}, f)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, self.path)
        directory = os.open(os.path.dirname(os.path.abspath(self.path)), os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)

    def live(self, agent, now=None):
        now = now or time.time()
        return [g for g in self.grants.values() if g["agent"] == agent and g["expires"] > now and not g.get("revoked")]


class Mail:
    def __init__(self, config, jmap, state):
        self.config = config
        self.jmap = jmap
        self.state = state
        self.agents = config["agents"]
        self.limits = config.get("limits", {})

    def domain(self):
        try:
            with open(self.config["domainFile"]) as f:
                domain = f.read().strip().lower()
        except OSError:
            domain = ""
        if not DOMAIN.match(domain):
            raise Refused(
                "the mail broker has no mail domain yet; the owner adds fastmail-domain-agent with `secret add`"
            )
        return domain

    def me(self, agent):
        return f"{agent}@{self.domain()}"

    def owners(self):
        domain = self.domain()
        return {f"{p}@{domain}" for p in self.config.get("ownerLocalParts", [])} | {
            a.lower() for a in self.config.get("ownerAddresses", [])
        }

    def find_identity(self, agent):
        me = self.me(agent)
        listed = self.jmap.call(("Identity/get", {}, "i"))["i"].get("list", [])
        for identity in listed:
            if str(identity.get("email", "")).lower() == me:
                return identity
        return None

    def identity_status(self, agent):
        identity = self.find_identity(agent)
        if identity is None:
            return {"ok": True, "exists": False, "address": self.me(agent), "name": self.agents[agent]["name"]}
        return {
            "ok": True,
            "exists": True,
            "address": self.me(agent),
            "name": identity.get("name"),
            "id": identity.get("id"),
        }

    def identity_create(self, agent):
        identity = self.find_identity(agent)
        if identity is not None:
            log(event="identity-create", agent=agent, result="exists", id=identity.get("id"))
            return {**self.identity_status(agent), "created": False}
        name = self.agents[agent]["name"]
        reply = self.jmap.call(("Identity/set", {"create": {"n": {"name": name, "email": self.me(agent)}}}, "s"))["s"]
        created = (reply.get("created") or {}).get("n")
        if not created:
            error = (reply.get("notCreated") or {}).get("n") or {}
            log(event="identity-create", agent=agent, result="refused", error=clip(error.get("type")))
            raise Refused(f"Fastmail refused the identity: {error.get('type')} {clip(error.get('description'))}")
        log(event="identity-create", agent=agent, result="created", id=created.get("id"))
        return {
            "ok": True,
            "exists": True,
            "created": True,
            "address": self.me(agent),
            "name": name,
            "id": created.get("id"),
        }

    def addressed_to(self, email, me):
        if me in addresses_of(email.get("to")) or me in addresses_of(email.get("cc")):
            return True
        delivered = header_values(email, "X-Delivered-to")
        return bool(delivered) and delivered[0].strip().lower() == me

    def classify(self, agent, email):
        sender = (addresses_of(email.get("from")) or [""])[0]
        refs = set()
        for name in ("In-Reply-To", "References"):
            for value in header_values(email, name):
                refs |= message_ids(value)
        received = email.get("receivedAt") or ""
        auth = authenticated(email, sender) if sender else False
        for grant in self.state.live(agent):
            if received and received < grant["createdIso"]:
                continue
            counterparts = grant.get("to", []) + grant.get("from", [])
            if refs & set(grant.get("messageIds", [])) and sender_matches(sender, counterparts):
                return {"trust": "expected", "grant": grant["id"], "purpose": grant["purpose"], "authenticated": auth}
            if grant.get("from") and sender_matches(sender, grant["from"]) and auth:
                return {"trust": "expected", "grant": grant["id"], "purpose": grant["purpose"], "authenticated": auth}
        return {"trust": "untrusted", "authenticated": auth}

    SUMMARY = ["id", "threadId", "receivedAt", "from", "to", "cc", "subject", "keywords", "headers", "preview"]

    def summary(self, agent, email):
        return {
            "id": email["id"],
            "threadId": email.get("threadId"),
            "receivedAt": email.get("receivedAt"),
            "from": addresses_of(email.get("from")),
            "fromName": ((email.get("from") or [{}])[0] or {}).get("name"),
            "to": addresses_of(email.get("to")),
            "cc": addresses_of(email.get("cc")),
            "subject": clip(email.get("subject"), MAX_SUBJECT),
            "messageId": next(iter(message_ids(" ".join(header_values(email, "Message-ID")))), None),
            "new": f"agentmail-seen-{agent}" not in (email.get("keywords") or {}),
            **self.classify(agent, email),
        }

    def list(self, agent, request):
        me = self.me(agent)
        limit = request.get("limit", 20)
        if type(limit) is not int or not 0 < limit <= MAX_LIST:
            raise Refused(f"limit must be 1 to {MAX_LIST}")
        roles = self.jmap.roles()
        excluded = [roles[r] for r in ("drafts", "sent", "trash") if r in roles]
        conditions = [{"to": me}, {"cc": me}, {"header": ["X-Delivered-to", me]}]
        filt = {
            "operator": "AND",
            "conditions": [{"inMailboxOtherThan": excluded}, {"operator": "OR", "conditions": conditions}],
        }
        if request.get("new"):
            filt["conditions"].append({"notKeyword": f"agentmail-seen-{agent}"})
        reply = self.jmap.call(
            (
                "Email/query",
                {
                    "filter": filt,
                    "sort": [{"property": "receivedAt", "isAscending": False}],
                    "limit": min(limit * 3, 150),
                },
                "q",
            ),
            (
                "Email/get",
                {"#ids": {"resultOf": "q", "name": "Email/query", "path": "/ids"}, "properties": self.SUMMARY},
                "g",
            ),
        )
        emails = [e for e in reply["g"].get("list", []) if self.addressed_to(e, me)][:limit]
        items = [self.summary(agent, e) for e in emails]
        log(
            event="list",
            agent=agent,
            n=len(items),
            items=[{"from": (i["from"] or [""])[0], "subject": clip(i["subject"], 120)} for i in items],
        )
        return {"ok": True, "address": me, "messages": items}

    def fetch(self, agent, email_id, body=False):
        if not isinstance(email_id, str) or not EMAIL_ID.match(email_id):
            raise Refused("bad message id")
        args = {
            "ids": [email_id],
            "properties": self.SUMMARY + (["textBody", "bodyValues", "mailboxIds"] if body else ["mailboxIds"]),
        }
        if body:
            args.update({"fetchTextBodyValues": True, "maxBodyValueBytes": MAX_TEXT})
        found = self.jmap.call(("Email/get", args, "g"))["g"].get("list", [])
        roles = self.jmap.roles()
        hidden = {roles[r] for r in ("drafts", "sent", "trash") if r in roles}
        if (
            not found
            or not self.addressed_to(found[0], self.me(agent))
            or not set(found[0].get("mailboxIds") or {}) - hidden
        ):
            raise Refused("no such message in this agent's mail")
        return found[0]

    def get(self, agent, request):
        email = self.fetch(agent, request.get("id"), body=True)
        parts = email.get("textBody") or []
        values = email.get("bodyValues") or {}
        text = "\n".join(values.get(p.get("partId"), {}).get("value", "") for p in parts)
        truncated = any(values.get(p.get("partId"), {}).get("isTruncated") for p in parts)
        kinds = {p.get("type") for p in parts}
        self.jmap.call(("Email/set", {"update": {email["id"]: {f"keywords/agentmail-seen-{agent}": True}}}, "k"))
        item = self.summary(agent, email)
        log(
            event="read",
            agent=agent,
            id=email["id"],
            counterpart=(item["from"] or [""])[0],
            subject=clip(item["subject"]),
            trust=item["trust"],
        )
        return {
            "ok": True,
            "message": {
                **item,
                "bodyType": "html" if kinds == {"text/html"} else "text",
                "body": text[:MAX_TEXT],
                "truncated": truncated,
            },
        }

    def admit_send(self, agent, recipients, grant_id):
        owners = self.owners()
        grant = None
        if grant_id is not None:
            if not isinstance(grant_id, str) or not GRANT_ID.match(grant_id):
                raise Refused("bad grant id")
            grant = next((g for g in self.state.live(agent) if g["id"] == grant_id), None)
            if grant is None:
                raise Refused(f"grant {grant_id} isn't a live grant for {agent}")
        outside = [r for r in recipients if r not in owners and not (grant and r in grant.get("to", []))]
        if outside:
            raise Refused(
                f"sending to {', '.join(outside)} needs Jesse's OK. Ask him in chat; once he agrees, he (or Tohru on the host, "
                f"at his request in a desktop chat) runs: agent-mail grant --agent {agent} "
                + " ".join(f"--to {r}" for r in outside)
                + " --purpose '<why>' --ttl 2h  — then send again with --grant <id>"
            )
        if grant and grant.get("sends", 0) >= grant.get("maxSends", 0):
            raise Refused(f"grant {grant['id']} has used all {grant['maxSends']} sends")
        now = time.time()
        today = [s for s in self.state.sends if s["ts"] > now - 86400]
        mine = [s for s in today if s["agent"] == agent]
        hour = self.limits.get("perHour", 10)
        day = self.limits.get("perDay", 40)
        total = self.limits.get("totalPerDay", 100)
        if sum(1 for s in mine if s["ts"] > now - 3600) >= hour:
            raise Refused(f"{agent} has sent {hour} messages in the last hour; wait before sending more")
        if len(mine) >= day:
            raise Refused(f"{agent} has sent {day} messages today; wait before sending more")
        if len(today) >= total:
            raise Refused(f"agents have sent {total} messages today; wait before sending more")
        return grant

    def send(self, agent, request):
        to = [address(a) for a in request.get("to") or []]
        cc = [address(a) for a in request.get("cc") or []]
        recipients = list(dict.fromkeys(to + cc))
        if not to:
            raise Refused("a message needs at least one To address")
        if len(recipients) > MAX_RECIPIENTS:
            raise Refused(f"at most {MAX_RECIPIENTS} recipients")
        subject = request.get("subject")
        text = request.get("text")
        if not isinstance(subject, str) or not subject.strip():
            raise Refused("a message needs a subject")
        subject = re.sub(r"[\r\n]+", " ", subject).strip()[:MAX_SUBJECT]
        if not isinstance(text, str) or len(text.encode()) > MAX_TEXT:
            raise Refused(f"the text must be a string of at most {MAX_TEXT >> 10} KiB")
        reply_to = request.get("replyTo")
        with self.state.lock:
            grant = self.admit_send(agent, recipients, request.get("grant"))
            parent = self.fetch(agent, reply_to) if reply_to is not None else None
            identity = self.find_identity(agent) or self.identity_create(agent)
            me = self.me(agent)
            domain = self.domain()
            mid = f"{secrets.token_hex(16)}.agent-mail@{domain}"
            email = {
                "mailboxIds": {self.jmap.roles()["drafts"]: True},
                "keywords": {"$draft": True, "$seen": True},
                "from": [{"name": self.agents[agent]["name"], "email": me}],
                "to": [{"email": a} for a in to],
                "cc": [{"email": a} for a in cc],
                "subject": subject,
                "messageId": [mid],
                "bodyValues": {"b": {"value": text}},
                "textBody": [{"partId": "b", "type": "text/plain"}],
            }
            if parent is not None:
                pmid = list(message_ids(" ".join(header_values(parent, "Message-ID"))))
                prefs = list(message_ids(" ".join(header_values(parent, "References"))))
                if pmid:
                    email["inReplyTo"] = pmid[:1]
                    email["references"] = (prefs + pmid[:1])[-20:]
            roles = self.jmap.roles()
            # Reserve the allowance and the Message-ID durably before submitting, so a lost reply
            # or a crash can't let a retry send past the limits.
            record = {
                "agent": agent,
                "ts": time.time(),
                "messageId": mid,
                "grant": grant and grant["id"],
                "status": "pending",
                "to": recipients,
                "subject": clip(subject),
            }
            self.state.sends.append(record)
            if grant:
                grant["sends"] = grant.get("sends", 0) + 1
                grant.setdefault("messageIds", []).append(mid)
            self.state.save()
            try:
                reply = self.submit(email, identity, me, recipients, roles)
            except Exception as error:  # noqa: BLE001
                record["status"] = "uncertain"
                self.state.save()
                log(
                    event="send",
                    agent=agent,
                    result="uncertain",
                    to=recipients,
                    subject=clip(subject),
                    error=clip(error),
                )
                raise Refused(
                    f"the send's outcome is unknown ({clip(error, 120)}). It still counts against your limits; don't send "
                    "it again. `agent-mail sent` checks Fastmail for it by Message-ID."
                ) from None
            created = (reply["e"].get("created") or {}).get("e")
            submitted = (reply["s"].get("created") or {}).get("s")
            refused = (reply["s"].get("notCreated") or {}).get("s")
            if not submitted and refused:
                # Fastmail answered that nothing was submitted, so the reservation is released.
                self.state.sends.remove(record)
                if grant:
                    grant["sends"] -= 1
                    grant["messageIds"].remove(mid)
                self.state.save()
                if created:
                    try:
                        self.jmap.call(("Email/set", {"destroy": [created["id"]]}, "d"))
                    except Refused:
                        pass
                error = (reply["e"].get("notCreated") or {}).get("e") or refused
                log(
                    event="send",
                    agent=agent,
                    result="failed",
                    to=recipients,
                    subject=clip(subject),
                    error=clip(error.get("type")),
                )
                raise Refused(f"Fastmail didn't send it: {error.get('type')} {clip(error.get('description'))}")
            if not submitted:
                record["status"] = "uncertain"
                self.state.save()
                log(event="send", agent=agent, result="uncertain", to=recipients, subject=clip(subject))
                raise Refused(
                    "Fastmail's answer neither confirmed nor refused the submission. It still counts against your "
                    "limits; don't send it again. `agent-mail sent` checks Fastmail for it by Message-ID."
                )
            moved = [a for n, a, t in reply.extra if n == "Email/set" and t == "s"]
            if not moved or not (moved[0].get("updated") or {}) or moved[0].get("notUpdated"):
                # The mail went out; only filing it in Sent didn't.
                log(event="send-filing", agent=agent, result="failed", messageId=mid)
            record["status"] = "sent"
            record["emailId"] = created.get("id")
            self.state.save()
        log(
            event="send",
            agent=agent,
            result="sent",
            to=recipients,
            subject=clip(subject),
            grant=grant and grant["id"],
            id=created.get("id"),
        )
        return {
            "ok": True,
            "id": created.get("id"),
            "messageId": mid,
            "from": me,
            "to": recipients,
            "grant": grant and grant["id"],
        }

    def submit(self, email, identity, me, recipients, roles):
        return self.jmap.call(
            ("Email/set", {"create": {"e": email}}, "e"),
            (
                "EmailSubmission/set",
                {
                    "create": {
                        "s": {
                            "identityId": identity["id"],
                            "emailId": "#e",
                            "envelope": {"mailFrom": {"email": me}, "rcptTo": [{"email": a} for a in recipients]},
                        }
                    },
                    "onSuccessUpdateEmail": {
                        "#s": {
                            f"mailboxIds/{roles['drafts']}": None,
                            f"mailboxIds/{roles['sent']}": True,
                            "keywords/$draft": None,
                        }
                    },
                },
                "s",
            ),
        )

    def sent(self, agent):
        """This agent's sends of the last day, reconciling uncertain ones by Message-ID; never resubmits."""
        with self.state.lock:
            records = [r for r in self.state.sends if r["agent"] == agent]
            changed = False
            for record in records:
                if record.get("status") not in ("uncertain", "pending") or not record.get("messageId"):
                    continue
                found = self.jmap.call(
                    (
                        "Email/query",
                        {"filter": {"header": ["Message-ID", f"<{record['messageId']}>"]}, "limit": 5},
                        "q",
                    ),
                    (
                        "Email/get",
                        {
                            "#ids": {"resultOf": "q", "name": "Email/query", "path": "/ids"},
                            "properties": ["mailboxIds", "keywords", "headers"],
                        },
                        "g",
                    ),
                )["g"].get("list", [])
                found = [
                    e for e in found if record["messageId"] in message_ids(" ".join(header_values(e, "Message-ID")))
                ]
                sent_box = self.jmap.roles()["sent"]
                if any(
                    sent_box in (e.get("mailboxIds") or {}) and "$draft" not in (e.get("keywords") or {}) for e in found
                ):
                    record["status"] = "sent"
                    changed = True
                    log(event="reconcile", agent=agent, messageId=record["messageId"], result="sent")
            if changed:
                self.state.save()
            return {
                "ok": True,
                "sends": [
                    {k: r.get(k) for k in ("ts", "messageId", "status", "to", "subject", "grant")} for r in records
                ],
            }

    def grants(self, agent):
        return {"ok": True, "grants": [self.public(g) for g in self.state.live(agent)]}

    @staticmethod
    def public(g):
        return {k: g.get(k) for k in ("id", "agent", "purpose", "to", "from", "expiresIso", "maxSends", "sends")}

    def agent_op(self, agent, request):
        op = request.get("op")
        if op == "identity-status":
            return self.identity_status(agent)
        if op == "identity-create":
            return self.identity_create(agent)
        if op == "list":
            return self.list(agent, request)
        if op == "get":
            return self.get(agent, request)
        if op == "send":
            return self.send(agent, request)
        if op == "grants":
            return self.grants(agent)
        if op == "sent":
            return self.sent(agent)
        raise Refused(f"unknown op {op!r}")

    def control_op(self, request):
        op = request.get("op")
        if op == "grant":
            agent = request.get("agent")
            if agent not in self.agents:
                raise Refused(f"unknown agent {agent!r}; known: {', '.join(sorted(self.agents))}")
            purpose = request.get("purpose")
            if not isinstance(purpose, str) or not purpose.strip() or len(purpose) > 300:
                raise Refused("a grant needs a purpose of at most 300 characters")
            to = sorted({address(a) for a in request.get("to") or []})
            senders = sorted({sender_pattern(a) for a in request.get("from") or []})
            if not to and not senders:
                raise Refused("a grant needs --to or --from")
            ttl = request.get("ttl", 7200)
            if type(ttl) is not int or not 60 <= ttl <= MAX_TTL:
                raise Refused("ttl must be 60 seconds to 7 days")
            max_sends = request.get("maxSends", 5 if to else 0)
            if type(max_sends) is not int or not 0 <= max_sends <= 50:
                raise Refused("maxSends must be 0 to 50")
            now = time.time()
            grant = {
                "id": secrets.token_hex(6),
                "agent": agent,
                "purpose": clip(purpose, 300),
                "to": to,
                "from": senders,
                "created": now,
                "createdIso": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now)),
                "expires": now + ttl,
                "expiresIso": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now + ttl)),
                "maxSends": max_sends,
                "sends": 0,
                "messageIds": [],
            }
            with self.state.lock:
                self.state.grants[grant["id"]] = grant
                self.state.save()
            log(event="grant", agent=agent, id=grant["id"], to=to, sender=senders, purpose=clip(purpose), ttl=ttl)
            return {"ok": True, "grant": self.public(grant)}
        if op == "revoke":
            gid = request.get("id")
            with self.state.lock:
                grant = self.state.grants.get(gid) if isinstance(gid, str) else None
                if grant is None:
                    raise Refused("no such grant")
                grant["revoked"] = True
                self.state.save()
            log(event="revoke", agent=grant["agent"], id=gid)
            return {"ok": True}
        if op == "grants":
            agent = request.get("agent")
            agents = [agent] if agent else list(self.agents)
            return {"ok": True, "grants": [self.public(g) for a in agents for g in self.state.live(a)]}
        raise Refused(f"unknown op {op!r}")


class Handler(socketserver.StreamRequestHandler):
    timeout = IDLE_TIMEOUT

    def handle(self):
        if not self.server.slots.acquire(blocking=False):
            self.reply({"ok": False, "error": "the mail broker is busy; try again shortly"})
            return
        request = {}
        try:
            request = json.loads(self.read_request() or b"{}")
            if not isinstance(request, dict):
                raise Refused("bad request: expected a JSON object")
            if self.server.agent is None:
                reply = self.server.mail.control_op(request)
            else:
                reply = self.server.mail.agent_op(self.server.agent, request)
        except Refused as error:
            reply = {"ok": False, "error": str(error)}
        except (ValueError, KeyError, TypeError) as error:
            reply = {"ok": False, "error": f"bad request: {error}"}
        except Exception as error:  # noqa: BLE001
            reply = {"ok": False, "error": f"internal error: {type(error).__name__}"}
        finally:
            self.server.slots.release()
        if not reply.get("ok"):
            log(
                event="refused",
                agent=self.server.agent or "control",
                op=clip(request.get("op"), 20),
                error=clip(reply["error"], 300),
            )
        self.reply(reply)

    def read_request(self):
        """One request line, within an absolute deadline however slowly it trickles in."""
        deadline = time.monotonic() + READ_DEADLINE
        data = b""
        while b"\n" not in data:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise Refused("request not received in time")
            self.connection.settimeout(remaining)
            try:
                chunk = self.connection.recv(65536)
            except TimeoutError:
                raise Refused("request not received in time") from None
            if not chunk:
                break
            data += chunk
            if len(data) > MAX_LINE:
                raise Refused("request too long")
        self.connection.settimeout(IDLE_TIMEOUT)
        return data.split(b"\n", 1)[0]

    def reply(self, reply):
        try:
            self.wfile.write((json.dumps(reply) + "\n").encode())
        except OSError:
            pass


class Server(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True

    def __init__(self, path, mail, agent, slots):
        self.mail = mail
        self.agent = agent
        self.slots = slots
        try:
            os.unlink(path)
        except FileNotFoundError:
            pass
        super().__init__(path, Handler)
        os.chmod(path, 0o660)


def serve(root, config, jmap, state):
    mail = Mail(config, jmap, state)
    # Each socket admits its own few requests, so one agent can't starve another or the control socket.
    servers = [Server(os.path.join(root, "control.sock"), mail, None, threading.BoundedSemaphore(MAX_REQUESTS))]
    for agent in config["agents"]:
        if not AGENT.match(agent):
            raise SystemExit(f"bad agent name {agent!r}")
        directory = os.path.join(root, "agent", agent)
        os.makedirs(directory, exist_ok=True)
        servers.append(
            Server(os.path.join(directory, "mail.sock"), mail, agent, threading.BoundedSemaphore(MAX_REQUESTS))
        )
    threads = [threading.Thread(target=s.serve_forever, daemon=True) for s in servers]
    for t in threads:
        t.start()
    return servers


def main(argv=None):
    parser = argparse.ArgumentParser(description="Per-agent Fastmail JMAP broker")
    parser.add_argument("--config", default="/etc/agent-broker/mail.json")
    parser.add_argument("--root", default=os.environ.get("AGENT_BROKER_SOCKET_DIR", "."))
    parser.add_argument("--state", default=os.path.join(os.environ.get("STATE_DIRECTORY", "."), "state.json"))
    args = parser.parse_args(argv)
    with open(args.config) as f:
        config = json.load(f)
    jmap = Jmap(config.get("session", "https://api.fastmail.com/jmap/session"), config["tokenFile"])
    serve(args.root, config, jmap, State(args.state))
    log(event="start", agents=sorted(config["agents"]))
    threading.Event().wait()


if __name__ == "__main__":
    main()
