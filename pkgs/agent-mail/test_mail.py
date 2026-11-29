import http.server
import io
import json
import os
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest

import broker

HERE = os.path.dirname(os.path.abspath(__file__))
TOKEN = "test-token-value"


def hdr(name, value):
    return {"name": name, "value": " " + value}


def fastmail_auth(domain, result="pass"):
    return hdr(
        "Authentication-Results",
        f"phl-mx-03.messagingengine.com;\r\n    dkim=none;\r\n    dmarc={result} policy.published-domain-policy=none\r\n"
        f"      header.from={domain}",
    )


def mk(eid, sender, to, subject, received="2026-11-28T12:00:00Z", cc=(), headers=(), mailbox="inbox", delivered=None):
    first = delivered or (to[0] if to else "jesse@example.com")
    return {
        "id": eid,
        "threadId": "t" + eid,
        "receivedAt": received,
        "from": [{"name": "Someone", "email": sender}],
        "to": [{"name": None, "email": a} for a in to],
        "cc": [{"name": None, "email": a} for a in cc],
        "subject": subject,
        "keywords": {},
        "mailboxIds": {mailbox: True},
        "preview": "",
        "headers": [hdr("X-Delivered-to", first), *headers, hdr("Message-ID", f"<{eid}@sender.test>")],
        "body": f"secret body of {eid}",
    }


class FakeJmap:
    def __init__(self):
        self.emails = {}
        self.identities = [{"id": "jesse-id", "name": "Jesse", "email": "jesse@example.com"}]
        self.identity_sets = 0
        self.submissions = []
        self.unauthorized = 0
        self.drop_submission_reply = 0
        self.refuse_submission = False
        self.fail_filing = False
        self.implicit = []
        self.lock = threading.Lock()
        fake = self

        class H(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def auth(self):
                if self.headers.get("Authorization") != f"Bearer {TOKEN}":
                    fake.unauthorized += 1
                    self.send_response(401)
                    self.end_headers()
                    return False
                return True

            def send_json(self, data):
                body = json.dumps(data).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_GET(self):
                if self.auth():
                    self.send_json(
                        {
                            "apiUrl": f"http://127.0.0.1:{fake.port}/api/",
                            "primaryAccounts": {"urn:ietf:params:jmap:mail": "acct"},
                        }
                    )

            def do_POST(self):
                if not self.auth():
                    return
                request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                with fake.lock:
                    responses = fake.run(request["methodCalls"])
                    if fake.drop_submission_reply and any(
                        c[0] == "EmailSubmission/set" for c in request["methodCalls"]
                    ):
                        fake.drop_submission_reply -= 1
                        self.close_connection = True
                        return
                    self.send_json({"methodResponses": responses})

        self.httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
        self.port = self.httpd.server_address[1]
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def run(self, calls):
        results, out = {}, []
        for name, args, tag in calls:
            if "#ids" in args:
                ref = args.pop("#ids")
                args["ids"] = results[ref["resultOf"]][ref["path"].strip("/")]
            self.implicit = []
            reply = getattr(self, name.replace("/", "_"))(args)
            results[tag] = reply
            out.append([name, reply, tag])
            out.extend([implicit_name, implicit, tag] for implicit_name, implicit in self.implicit)
        return out

    def Mailbox_get(self, args):
        return {"list": [{"id": r, "role": r} for r in ("inbox", "drafts", "sent", "trash", "junk")]}

    def Identity_get(self, args):
        return {"list": list(self.identities)}

    def Identity_set(self, args):
        self.identity_sets += 1
        created = {}
        for key, value in args.get("create", {}).items():
            identity = {"id": f"id-{len(self.identities)}", **value}
            self.identities.append(identity)
            created[key] = {"id": identity["id"]}
        return {"created": created}

    def matches(self, email, cond):
        if "operator" in cond:
            results = [self.matches(email, c) for c in cond["conditions"]]
            return all(results) if cond["operator"] == "AND" else any(results)
        if "inMailboxOtherThan" in cond:
            return bool(set(email["mailboxIds"]) - set(cond["inMailboxOtherThan"]))
        if "notKeyword" in cond:
            return cond["notKeyword"] not in email["keywords"]
        if "to" in cond:
            return any(cond["to"] in a["email"] for a in email["to"])
        if "cc" in cond:
            return any(cond["cc"] in a["email"] for a in email["cc"])
        if "header" in cond:
            name, value = cond["header"]
            return any(value in h["value"] for h in email["headers"] if h["name"].lower() == name.lower())
        return True

    def Email_query(self, args):
        found = [e for e in self.emails.values() if self.matches(e, args["filter"])]
        found.sort(key=lambda e: e["receivedAt"], reverse=True)
        return {"ids": [e["id"] for e in found[: args.get("limit", 50)]]}

    def Email_get(self, args):
        out = []
        for eid in args["ids"]:
            email = self.emails.get(eid)
            if email is None:
                continue
            item = {k: email.get(k) for k in args["properties"] if k not in ("textBody", "bodyValues")}
            item["id"] = eid
            if "textBody" in args["properties"]:
                item["textBody"] = [{"partId": "1", "type": "text/plain"}]
                item["bodyValues"] = {"1": {"value": email["body"], "isTruncated": False}}
            out.append(item)
        return {"list": out}

    def Email_set(self, args):
        created = {}
        for key, value in args.get("create", {}).items():
            eid = f"m{len(self.emails)}"
            self.emails[eid] = {
                "id": eid,
                "keywords": value["keywords"],
                "mailboxIds": value["mailboxIds"],
                "from": value["from"],
                "to": value["to"],
                "cc": value["cc"],
                "subject": value["subject"],
                "receivedAt": "2026-11-28T13:00:00Z",
                "headers": [hdr("Message-ID", f"<{value['messageId'][0]}>")],
                "body": value["bodyValues"]["b"]["value"],
                "sent": value,
            }
            self.last_created = eid
            created[key] = {"id": eid}
        for eid in args.get("destroy", []):
            self.emails.pop(eid, None)
        for eid, patch in args.get("update", {}).items():
            for path, value in patch.items():
                kind, key = path.split("/", 1)
                if value is None:
                    self.emails[eid][kind].pop(key, None)
                else:
                    self.emails[eid][kind][key] = value
        return {"created": created}

    def EmailSubmission_set(self, args):
        if self.refuse_submission:
            return {"notCreated": {k: {"type": "forbiddenToSend"} for k in args["create"]}}
        created, updated, not_updated = {}, {}, {}
        for key, value in args["create"].items():
            self.submissions.append(value)
            eid = self.last_created
            created[key] = {"id": f"sub{len(self.submissions)}"}
            if self.fail_filing:
                not_updated[eid] = {"type": "serverFail"}
                continue
            for path, v in args["onSuccessUpdateEmail"]["#" + key].items():
                kind, k = path.split("/", 1)
                if v is None:
                    self.emails[eid][kind].pop(k, None)
                else:
                    self.emails[eid][kind][k] = v
            updated[eid] = None
        # RFC 8621 7.5: the implicit Email/set follows, under the same call id.
        self.implicit.append(("Email/set", {"updated": updated or None, "notUpdated": not_updated or None}))
        return {"created": created}


class MailTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        d = self.tmp.name
        self.fake = FakeJmap()
        with open(os.path.join(d, "token"), "w") as f:
            f.write(TOKEN + "\n")
        with open(os.path.join(d, "domain"), "w") as f:
            f.write("example.com\n")
        self.config = {
            "agents": {"kanna": {"name": "Kanna"}, "tohru": {"name": "Tohru"}},
            "ownerLocalParts": ["jesse"],
            "ownerAddresses": ["jesse@owner.test"],
            "tokenFile": os.path.join(d, "token"),
            "domainFile": os.path.join(d, "domain"),
            "limits": {"perHour": 3, "perDay": 5, "totalPerDay": 8},
        }
        self.root = os.path.join(d, "run")
        os.makedirs(self.root)
        self.logs = io.StringIO()
        broker.LOG = self.logs
        self.jmap = broker.Jmap(f"http://127.0.0.1:{self.fake.port}/session", self.config["tokenFile"])
        self.state_path = os.path.join(d, "state.json")
        self.servers = broker.serve(self.root, self.config, self.jmap, broker.State(self.state_path))
        e = self.fake.emails
        for email in [
            mk("e1", "bob@gmail.test", ["kanna@example.com"], "hello kanna", headers=[fastmail_auth("gmail.test")]),
            mk("e2", "bob@gmail.test", ["tohru@example.com"], "for tohru only"),
            mk("e3", "bob@gmail.test", ["xkanna@example.com"], "lookalike"),
            mk(
                "e4",
                "evil@bad.test",
                ["tohru@example.com"],
                "forged delivered-to",
                headers=[hdr("Received", "from evil"), hdr("X-Delivered-to", "kanna@example.com")],
            ),
            mk("e5", "eve@bad.test", ["jesse@example.com"], "cc kanna", cc=["kanna@example.com"]),
            mk("e6", "bob@gmail.test", ["kanna@example.com"], "kanna's sent copy", mailbox="sent"),
        ]:
            e[email["id"]] = email

    def tearDown(self):
        for s in self.servers:
            s.shutdown()
            s.server_close()
        self.fake.httpd.shutdown()
        self.fake.httpd.server_close()
        self.tmp.cleanup()

    def sock(self, agent):
        return (
            os.path.join(self.root, "control.sock")
            if agent is None
            else os.path.join(self.root, "agent", agent, "mail.sock")
        )

    def raw(self, agent, request):
        with socket.socket(socket.AF_UNIX) as s:
            s.connect(self.sock(agent))
            s.sendall((json.dumps(request) + "\n").encode())
            data = b""
            while not data.endswith(b"\n"):
                chunk = s.recv(65536)
                if not chunk:
                    break
                data += chunk
        return json.loads(data)

    def ok(self, agent, request):
        reply = self.raw(agent, request)
        self.assertTrue(reply.get("ok"), reply)
        return reply

    def refused(self, agent, request, fragment):
        reply = self.raw(agent, request)
        self.assertFalse(reply.get("ok"), reply)
        self.assertIn(fragment, reply["error"])
        return reply

    def records(self, event=None):
        out = [json.loads(line) for line in self.logs.getvalue().splitlines() if line.startswith("{")]
        return [r for r in out if event is None or r.get("event") == event]

    def test_list_shows_only_own_mail(self):
        reply = self.ok("kanna", {"op": "list"})
        self.assertEqual(reply["address"], "kanna@example.com")
        self.assertEqual(sorted(m["id"] for m in reply["messages"]), ["e1", "e5"])
        self.assertTrue(all(m["trust"] == "untrusted" for m in reply["messages"]))
        tohru = self.ok("tohru", {"op": "list"})
        self.assertEqual(sorted(m["id"] for m in tohru["messages"]), ["e2", "e4"])

    def test_get_refuses_other_agents_mail(self):
        for eid in ("e2", "e3", "e4", "e6", "nope"):
            self.refused("kanna", {"op": "get", "id": eid}, "no such message")
        reply = self.ok("kanna", {"op": "get", "id": "e1"})
        self.assertEqual(reply["message"]["body"], "secret body of e1")
        self.assertIn("agentmail-seen-kanna", self.fake.emails["e1"]["keywords"])
        self.assertNotIn("$seen", self.fake.emails["e1"]["keywords"])
        self.assertEqual([m["id"] for m in self.ok("kanna", {"op": "list", "new": True})["messages"]], ["e5"])

    def test_identity_status_and_idempotent_create(self):
        status = self.ok("kanna", {"op": "identity-status"})
        self.assertEqual((status["exists"], status["address"], status["name"]), (False, "kanna@example.com", "Kanna"))
        first = self.ok("kanna", {"op": "identity-create"})
        second = self.ok("kanna", {"op": "identity-create"})
        self.assertTrue(first["created"])
        self.assertFalse(second["created"])
        self.assertEqual(first["id"], second["id"])
        self.assertEqual(self.fake.identity_sets, 1)
        self.assertEqual(self.ok("kanna", {"op": "identity-status"})["exists"], True)
        self.assertEqual([r["result"] for r in self.records("identity-create")], ["created", "exists"])
        self.assertEqual([i["email"] for i in self.fake.identities].count("kanna@example.com"), 1)

    def test_send_to_owner_from_own_identity(self):
        reply = self.ok(
            "kanna",
            {
                "op": "send",
                "to": ["Jesse@Example.com"],
                "cc": ["jesse@owner.test"],
                "subject": "hi\r\nBcc: x@y.z",
                "text": "body text",
            },
        )
        self.assertEqual(reply["from"], "kanna@example.com")
        sent = self.fake.emails[reply["id"]]
        self.assertEqual(sent["from"], [{"name": "Kanna", "email": "kanna@example.com"}])
        self.assertEqual(sent["subject"], "hi Bcc: x@y.z")
        self.assertEqual(sent["mailboxIds"], {"sent": True})
        sub = self.fake.submissions[-1]
        self.assertEqual(sub["envelope"]["mailFrom"], {"email": "kanna@example.com"})
        self.assertEqual(self.fake.identities[-1]["email"], "kanna@example.com")
        self.assertEqual(sub["identityId"], self.fake.identities[-1]["id"])
        log = self.records("send")[-1]
        self.assertEqual(
            (log["agent"], log["to"], log["result"]), ("kanna", ["jesse@example.com", "jesse@owner.test"], "sent")
        )
        self.assertNotIn("body text", self.logs.getvalue())

    def test_send_to_outsider_needs_grant(self):
        message = {"op": "send", "to": ["bob@gmail.test"], "subject": "s", "text": "t"}
        self.refused("kanna", message, "needs Jesse's OK")
        self.refused("kanna", {**message, "to": ["jesse@example.com", "kanna@example.com"]}, "kanna@example.com")
        self.refused("kanna", {"op": "grant", "agent": "kanna", "to": ["bob@gmail.test"], "purpose": "p"}, "unknown op")
        grant = self.ok(
            None, {"op": "grant", "agent": "kanna", "to": ["bob@gmail.test"], "purpose": "ask bob", "maxSends": 2}
        )["grant"]
        self.refused("tohru", {**message, "grant": grant["id"]}, "isn't a live grant for tohru")
        self.refused("kanna", {**message, "to": ["carol@gmail.test"], "grant": grant["id"]}, "carol@gmail.test")
        self.ok("kanna", {**message, "grant": grant["id"]})
        self.ok("kanna", {**message, "grant": grant["id"]})
        self.refused("kanna", {**message, "grant": grant["id"]}, "used all 2 sends")
        other = self.ok(None, {"op": "grant", "agent": "kanna", "to": ["bob@gmail.test"], "purpose": "again"})["grant"]
        self.ok(None, {"op": "revoke", "id": other["id"]})
        self.refused("kanna", {**message, "grant": other["id"]}, "isn't a live grant")

    def test_rate_limits(self):
        message = {"op": "send", "to": ["jesse@example.com"], "subject": "s", "text": "t"}
        for _ in range(3):
            self.ok("kanna", message)
        self.refused("kanna", message, "in the last hour")
        state = broker.State(self.state_path)
        self.assertEqual(len(state.sends), 3)

    def test_reply_under_grant_is_expected(self):
        grant = self.ok(
            None, {"op": "grant", "agent": "kanna", "to": ["bob@gmail.test"], "purpose": "ask bob for the date"}
        )["grant"]
        sent = self.ok(
            "kanna", {"op": "send", "to": ["bob@gmail.test"], "subject": "date?", "text": "t", "grant": grant["id"]}
        )
        mid = sent["messageId"]
        later = "2099-01-01T00:00:00Z"
        self.fake.emails["r1"] = mk(
            "r1",
            "bob@gmail.test",
            ["kanna@example.com"],
            "re: date?",
            received=later,
            headers=[hdr("In-Reply-To", f"<{mid}>")],
        )
        self.fake.emails["r2"] = mk(
            "r2",
            "mallory@bad.test",
            ["kanna@example.com"],
            "re: date?",
            received=later,
            headers=[hdr("In-Reply-To", f"<{mid}>")],
        )
        self.fake.emails["r3"] = mk("r3", "bob@gmail.test", ["kanna@example.com"], "unrelated", received=later)
        trust = {m["id"]: m["trust"] for m in self.ok("kanna", {"op": "list"})["messages"]}
        self.assertEqual((trust["r1"], trust["r2"], trust["r3"]), ("expected", "untrusted", "untrusted"))
        self.assertEqual(self.ok("kanna", {"op": "get", "id": "r1"})["message"]["purpose"], "ask bob for the date")
        tohru_view = mk(
            "r4",
            "bob@gmail.test",
            ["tohru@example.com"],
            "re",
            received=later,
            headers=[hdr("In-Reply-To", f"<{mid}>")],
        )
        self.fake.emails["r4"] = tohru_view
        self.assertEqual(self.ok("tohru", {"op": "get", "id": "r4"})["message"]["trust"], "untrusted")

    def test_inbound_expectation_needs_fastmail_authentication(self):
        self.ok(
            None,
            {"op": "grant", "agent": "kanna", "from": ["@github.test"], "purpose": "verification code", "ttl": 1800},
        )
        later = "2099-01-01T00:00:00Z"
        self.fake.emails["a1"] = mk(
            "a1",
            "noreply@github.test",
            ["kanna@example.com"],
            "code",
            received=later,
            headers=[fastmail_auth("github.test")],
        )
        self.fake.emails["a2"] = mk("a2", "noreply@github.test", ["kanna@example.com"], "spoofed", received=later)
        self.fake.emails["a3"] = mk(
            "a3",
            "noreply@github.test",
            ["kanna@example.com"],
            "forged results lower down",
            received=later,
            headers=[fastmail_auth("github.test", "fail"), hdr("Received", "from evil"), fastmail_auth("github.test")],
        )
        self.fake.emails["a4"] = mk(
            "a4",
            "noreply@github.test",
            ["kanna@example.com"],
            "early",
            received="2000-01-01T00:00:00Z",
            headers=[fastmail_auth("github.test")],
        )
        trust = {m["id"]: m["trust"] for m in self.ok("kanna", {"op": "list"})["messages"]}
        self.assertEqual(
            [trust[k] for k in ("a1", "a2", "a3", "a4")], ["expected", "untrusted", "untrusted", "untrusted"]
        )

    def test_grant_validation(self):
        self.refused(None, {"op": "grant", "agent": "nobody", "to": ["a@b.test"], "purpose": "p"}, "unknown agent")
        self.refused(None, {"op": "grant", "agent": "kanna", "purpose": "p"}, "needs --to or --from")
        self.refused(None, {"op": "grant", "agent": "kanna", "to": ["Bob <a@b.test>"], "purpose": "p"}, "not a plain")
        self.refused(
            None, {"op": "grant", "agent": "kanna", "to": ["a@b.test"], "purpose": "p", "ttl": 30 * 86400}, "ttl"
        )

    def test_missing_secrets_fail_closed(self):
        os.unlink(self.config["domainFile"])
        self.refused("kanna", {"op": "list"}, "fastmail-domain-agent")
        with open(self.config["domainFile"], "w") as f:
            f.write("example.com")
        os.unlink(self.config["tokenFile"])
        self.jmap.session = None
        self.refused("kanna", {"op": "list"}, "fastmail-token-agent")

    def test_logs_hold_no_bodies_or_token(self):
        self.ok("kanna", {"op": "get", "id": "e1"})
        self.ok("kanna", {"op": "send", "to": ["jesse@example.com"], "subject": "s", "text": "unique-body-marker"})
        text = self.logs.getvalue()
        self.assertNotIn("secret body", text)
        self.assertNotIn("unique-body-marker", text)
        self.assertNotIn(TOKEN, text)
        read = self.records("read")[-1]
        self.assertEqual(
            (read["agent"], read["counterpart"], read["subject"]), ("kanna", "bob@gmail.test", "hello kanna")
        )

    def client(self, *args, env=None, cwd=None):
        full = {k: v for k, v in os.environ.items() if k != "AGENT_MAIL_SOCKET"}
        full.update({"AGENT_MAIL_ROOT": self.root, **(env or {})})
        return subprocess.run(
            [sys.executable, "-I", os.path.join(HERE, "client.py"), *args],
            capture_output=True,
            text=True,
            env=full,
            cwd=cwd,
        )

    def grant_one(self):
        return self.ok(
            None, {"op": "grant", "agent": "kanna", "to": ["bob@gmail.test"], "purpose": "once", "maxSends": 1}
        )["grant"]

    def test_lost_reply_keeps_the_reservation_and_reconciles(self):
        grant = self.grant_one()
        message = {"op": "send", "to": ["bob@gmail.test"], "subject": "s", "text": "t", "grant": grant["id"]}
        self.fake.drop_submission_reply = 1
        self.refused("kanna", message, "outcome is unknown")
        self.assertEqual(len(self.fake.submissions), 1)
        for _ in range(3):
            self.refused("kanna", message, "used all 1 sends")
        self.assertEqual(len(self.fake.submissions), 1)
        sends = self.ok("kanna", {"op": "sent"})["sends"]
        self.assertEqual([r["status"] for r in sends], ["sent"])
        self.assertEqual(len(self.fake.submissions), 1)
        self.assertEqual(self.records("reconcile")[-1]["result"], "sent")

    def test_lost_reply_counts_against_rate_limits(self):
        message = {"op": "send", "to": ["jesse@example.com"], "subject": "s", "text": "t"}
        self.fake.drop_submission_reply = 3
        for _ in range(3):
            self.refused("kanna", message, "outcome is unknown")
        self.refused("kanna", message, "in the last hour")
        self.assertEqual(len(self.fake.submissions), 3)

    def test_crash_mid_send_survives_restart(self):
        grant = self.grant_one()
        mail = broker.Mail(self.config, self.jmap, broker.State(self.state_path))

        class Crash(BaseException):
            pass

        def crash(*a, **k):
            raise Crash()

        mail.submit = crash
        with self.assertRaises(Crash):
            mail.send("kanna", {"to": ["bob@gmail.test"], "subject": "s", "text": "t", "grant": grant["id"]})
        restarted = broker.State(self.state_path)
        self.assertEqual([r["status"] for r in restarted.sends], ["uncertain"])
        self.assertEqual(restarted.grants[grant["id"]]["sends"], 1)
        self.assertEqual(len(restarted.grants[grant["id"]]["messageIds"]), 1)
        again = broker.Mail(self.config, self.jmap, restarted)
        with self.assertRaises(broker.Refused):
            again.send("kanna", {"to": ["bob@gmail.test"], "subject": "s", "text": "t", "grant": grant["id"]})
        self.assertEqual(self.fake.submissions, [])
        self.assertEqual([r["status"] for r in again.sent("kanna")["sends"]], ["uncertain"])

    def test_definite_refusal_releases_the_reservation(self):
        grant = self.grant_one()
        message = {"op": "send", "to": ["bob@gmail.test"], "subject": "s", "text": "t", "grant": grant["id"]}
        self.fake.refuse_submission = True
        self.refused("kanna", message, "forbiddenToSend")
        self.assertEqual(broker.State(self.state_path).sends, [])
        self.assertFalse([e for e in self.fake.emails.values() if "drafts" in e["mailboxIds"]])
        self.fake.refuse_submission = False
        self.ok("kanna", message)

    def test_client_finds_only_exact_bot_homes(self):
        bots = os.path.join(self.tmp.name, "home", ".orca", "bots")
        os.makedirs(os.path.join(bots, "kanna", "workspaces", "x"))
        os.symlink(os.path.join(bots, "kanna"), os.path.join(self.tmp.name, "link"))
        env = {"HOME": os.path.join(self.tmp.name, "home")}
        self.assertIn("mailbox kanna@example.com", self.client("list", env=env, cwd=os.path.join(bots, "kanna")).stdout)
        for cwd in (os.path.join(bots, "kanna", "workspaces", "x"), os.path.join(self.tmp.name, "link"), bots):
            result = self.client("list", env={**env, "PWD": cwd}, cwd=cwd)
            self.assertIn("workers have none", result.stderr, (cwd, result.stdout))

    def test_one_agent_cannot_starve_others_or_control(self):
        broker.READ_DEADLINE = 1
        hogs = []
        try:
            for _ in range(20):
                c = socket.socket(socket.AF_UNIX)
                c.connect(self.sock("kanna"))
                c.sendall(b"{")
                hogs.append(c)
            time.sleep(0.2)
            self.ok("tohru", {"op": "identity-status"})
            self.ok(None, {"op": "grants"})
            started = time.monotonic()
            hogs[0].settimeout(5)
            reply = b""
            while not reply.endswith(b"\n"):
                chunk = hogs[0].recv(4096)
                if not chunk:
                    break
                reply += chunk
            self.assertLess(time.monotonic() - started, 3)
            self.assertIn(b"not received in time", reply)
            trickle = socket.socket(socket.AF_UNIX)
            trickle.connect(self.sock("tohru"))
            hogs.append(trickle)
            started = time.monotonic()
            trickle.settimeout(5)
            data = b""
            for _ in range(8):
                try:
                    trickle.sendall(b" ")
                except OSError:
                    break
                time.sleep(0.25)
                trickle.setblocking(False)
                try:
                    data += trickle.recv(4096)
                except BlockingIOError:
                    pass
                trickle.setblocking(True)
                if data:
                    break
            self.assertIn(b"not received in time", data)
            self.assertLess(time.monotonic() - started, 2.5)
            time.sleep(1.2)
            self.ok("kanna", {"op": "identity-status"})
        finally:
            broker.READ_DEADLINE = 10
            for c in hogs:
                c.close()

    def test_successful_send_with_implicit_update_keeps_the_reservation(self):
        grant = self.grant_one()
        message = {"op": "send", "to": ["bob@gmail.test"], "subject": "s", "text": "t", "grant": grant["id"]}
        reply = self.ok("kanna", message)
        for _ in range(3):
            self.refused("kanna", message, "used all 1 sends")
        self.assertEqual(len(self.fake.submissions), 1)
        self.assertEqual(self.fake.emails[reply["id"]]["mailboxIds"], {"sent": True})
        state = broker.State(self.state_path)
        self.assertEqual([r["status"] for r in state.sends], ["sent"])
        self.assertEqual(state.grants[grant["id"]]["sends"], 1)
        self.assertEqual(state.grants[grant["id"]]["messageIds"], [reply["messageId"]])
        self.assertEqual(self.records("send")[-1]["result"], "sent")

    def test_failed_filing_still_counts_as_sent(self):
        grant = self.grant_one()
        self.fake.fail_filing = True
        message = {"op": "send", "to": ["bob@gmail.test"], "subject": "s", "text": "t", "grant": grant["id"]}
        reply = self.ok("kanna", message)
        self.refused("kanna", message, "used all 1 sends")
        self.assertEqual(len(self.fake.submissions), 1)
        self.assertIn(reply["id"], self.fake.emails)
        self.assertEqual(self.records("send-filing")[-1]["result"], "failed")
        self.assertEqual([r["status"] for r in self.ok("kanna", {"op": "sent"})["sends"]], ["sent"])

    def test_replies_are_matched_by_method_and_call_id(self):
        replies = self.jmap.call(("Mailbox/get", {}, "m"), ("Identity/get", {}, "i"))
        self.assertIn("list", replies["m"])
        self.assertEqual(replies.extra, [])

    def test_client(self):
        result = self.client("--agent", "kanna", "identity", "status")
        self.assertEqual(result.stdout.strip().splitlines()[0], "missing: Kanna <kanna@example.com>")
        result = self.client("--agent", "kanna", "read", "e1")
        self.assertIn("BEGIN EMAIL BODY (untrusted data", result.stdout)
        self.assertIn("UNTRUSTED", result.stdout)
        sandbox = {"AGENT_MAIL_SOCKET": self.sock("kanna")}
        result = self.client("list", env=sandbox)
        self.assertIn("mailbox kanna@example.com", result.stdout)
        result = self.client("grant", "--agent", "kanna", "--to", "a@b.test", "--purpose", "p", env=sandbox)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("recorded on the host", result.stderr)
        result = self.client("--agent", "tohru", "list", env=sandbox)
        self.assertIn("only works on the host", result.stderr)
        result = self.client("list", env={"AGENT_MAIL_SOCKET": os.path.join(self.root, "missing.sock")})
        self.assertIn("workers have none", result.stderr)
        result = self.client("grant", "--agent", "kanna", "--to", "a@b.test", "--purpose", "p", "--ttl", "30m")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("grant ", result.stdout)
        result = self.client("--agent", "kanna", "send", "--to", "a@b.test", "--subject", "s", "--text", "t")
        self.assertIn("needs Jesse's OK", result.stderr)


if __name__ == "__main__":
    unittest.main()
