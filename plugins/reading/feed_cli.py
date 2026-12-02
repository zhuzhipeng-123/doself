"""Read a bounded RSS/Atom response and emit one UTF-8 JSON record."""

import argparse
from email.utils import parsedate_to_datetime
from datetime import datetime, timezone
import gzip
import hashlib
from html.parser import HTMLParser
from http.client import HTTPException
from io import BytesIO
import json
import re
from urllib.error import HTTPError, URLError
from urllib.parse import urljoin, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener
from xml.etree import ElementTree as ET

MAX_BYTES = 2 * 1024 * 1024
ATOM = "{http://www.w3.org/2005/Atom}"
XML_BASE = "{http://www.w3.org/XML/1998/namespace}base"


def public_link(value, base):
    try:
        url = urljoin(base, value.strip())
        parts = urlsplit(url)
        if parts.scheme in ("http", "https") and parts.hostname and not parts.username and not parts.password:
            return url[:4000]
    except ValueError:
        pass
    return ""


class Excerpt(HTMLParser):
    def __init__(self, base):
        super().__init__()
        self.base = base
        self.text = []
        self.links = []
        self.hidden = 0
        self.anchor = None
        self.original_url = None

    def handle_starttag(self, tag, attrs):
        if tag in ("script", "style"):
            self.hidden += 1
        if tag != "a" or self.hidden:
            return
        href = dict(attrs).get("href")
        url = public_link(href, self.base) if href else ""
        self.anchor = (url, [])
        if url and urlsplit(url).hostname == "github.com" and url not in self.links and len(self.links) < 10:
            self.links.append(url)

    def handle_endtag(self, tag):
        if tag == "a" and self.anchor:
            url, label = self.anchor
            if url and "".join(label).strip() in ("原文", "阅读原文", "查看原文"):
                self.original_url = url
            self.anchor = None
        if tag in ("script", "style") and self.hidden:
            self.hidden -= 1

    def handle_data(self, data):
        if not self.hidden:
            self.text.append(data)
            if self.anchor:
                self.anchor[1].append(data)


def content(element, base):
    parser = Excerpt(base)
    if element is not None:
        if len(element):
            for child in element:
                tag = child.tag.rsplit("}", 1)[-1]
                parser.handle_starttag(tag, list(child.attrib.items()))
                for node in child.iter():
                    if node is not child:
                        parser.handle_starttag(node.tag.rsplit("}", 1)[-1], list(node.attrib.items()))
                    if node.text:
                        parser.handle_data(node.text)
                    if node is not child:
                        parser.handle_endtag(node.tag.rsplit("}", 1)[-1])
                    if node.tail:
                        parser.handle_data(node.tail)
                parser.handle_endtag(tag)
        elif element.get("type") == "text":
            parser.handle_data(element.text or "")
        else:
            parser.feed(element.text or "")
            parser.close()
    return " ".join(" ".join(parser.text).split())[:6000], parser.links, parser.original_url


def date(value):
    for read in (lambda v: datetime.fromisoformat(v.replace("Z", "+00:00")), parsedate_to_datetime):
        try:
            parsed = read(value)
            if parsed.tzinfo:
                return parsed.astimezone(timezone.utc).isoformat()
        except (TypeError, ValueError, OverflowError):
            continue
    return None


def parse(raw, url, original_links=False):
    if re.search(br"<!\s*(DOCTYPE|ENTITY)", raw, re.IGNORECASE) or b"\x00" in raw:
        raise ValueError("UNSUPPORTED_XML")
    try:
        root = ET.fromstring(raw)
    except ET.ParseError as error:
        raise ValueError("INVALID_XML") from error
    atom = root.tag in (ATOM + "feed", "feed")
    prefix = ATOM if root.tag == ATOM + "feed" else ""
    if atom:
        container = root
        entries = root.findall(prefix + "entry")
    elif root.tag == "rss":
        container = root.find("channel")
        if container is None:
            raise ValueError("INVALID_XML")
        entries = container.findall("item")
    else:
        raise ValueError("UNSUPPORTED_FEED")
    base = urljoin(url, root.get(XML_BASE, ""))
    if container is not root:
        base = urljoin(base, container.get(XML_BASE, ""))
    items = []
    for entry in entries[:200]:
        item_base = urljoin(base, entry.get(XML_BASE, ""))
        link = entry.findtext("link", "") if not atom else ""
        if atom:
            for candidate in entry.findall(prefix + "link"):
                if candidate.get("rel", "alternate") == "alternate" and candidate.get("href"):
                    link = urljoin(urljoin(item_base, candidate.get(XML_BASE, "")), candidate.get("href"))
                    break
        original = public_link(link, item_base) if link.strip() else ""
        if not original:
            continue
        field_names = (prefix + "content", prefix + "summary") if atom else (
            "{http://purl.org/rss/1.0/modules/content/}encoded", "description")
        body = next((node for name in field_names if (node := entry.find(name)) is not None), None)
        excerpt, links, original_url = content(body, original)
        if urlsplit(original).hostname == "github.com" and original not in links:
            links.insert(0, original)
        title, _, _ = content(entry.find(prefix + "title"), original)
        published = (entry.findtext(prefix + "published") or entry.findtext(prefix + "updated")) if atom else entry.findtext("pubDate")
        key = entry.findtext(prefix + "id" if atom else "guid") or original
        item = {"key": key[:2000], "title": (title or original)[:500], "url": original,
                "excerpt": excerpt, "publishedAt": date(published) if published else None, "github": links[:10]}
        if original_links and original_url and original_url != original:
            item["originalUrl"] = original_url
        if original_links:
            item["excerpt"] = re.sub(r"(?:\s*🔗?\s*阅读原文)?\s+via AIHOT\s+·\s+https://aihot\.news/\S+\s*$", "", excerpt)
        items.append(item)
    if entries and not items:
        raise ValueError("NO_READABLE_ITEMS")
    return items


class FeedRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        old = urlsplit(req.full_url)
        new = urlsplit(newurl)
        if old.netloc.lower() != new.netloc.lower() or old.scheme != new.scheme:
            raise HTTPError(req.full_url, code, "Cross-origin redirect", headers, fp)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def collect(args):
    output = {"status": "failed", "httpStatus": None, "items": [], "hash": None, "error": None, "exitCode": 2}
    headers = {"User-Agent": "DoSelf/0.1", "Accept": "application/rss+xml, application/atom+xml, application/xml",
               "Accept-Encoding": "gzip"}
    if args.etag:
        headers["If-None-Match"] = args.etag
    if args.last_modified:
        headers["If-Modified-Since"] = args.last_modified
    try:
        if not public_link(args.url, ""):
            raise ValueError("INVALID_URL")
        with build_opener(FeedRedirect()).open(Request(args.url, headers=headers), timeout=9) as response:
            output["httpStatus"] = response.status
            if response.status != 200:
                raise ValueError("INCOMPLETE_RESPONSE")
            length = response.headers.get("Content-Length")
            if length and int(length) > MAX_BYTES:
                raise ValueError("FEED_TOO_LARGE")
            raw = response.read(MAX_BYTES + 1)
            if length and len(raw) != int(length):
                raise ValueError("TRUNCATED_RESPONSE")
            if len(raw) > MAX_BYTES:
                raise ValueError("FEED_TOO_LARGE")
            encoding = response.headers.get("Content-Encoding", "identity").lower().strip()
            if encoding == "gzip":
                try:
                    with gzip.GzipFile(fileobj=BytesIO(raw)) as compressed:
                        raw = compressed.read(MAX_BYTES + 1)
                except (OSError, EOFError) as error:
                    raise ValueError("INVALID_COMPRESSION") from error
                if len(raw) > MAX_BYTES:
                    raise ValueError("FEED_TOO_LARGE")
            elif encoding not in ("", "identity"):
                raise ValueError("UNSUPPORTED_COMPRESSION")
            items = parse(raw, response.geturl(), args.original_links)
            output.update(status="updated" if items else "empty", items=items,
                          hash=hashlib.sha256(raw).hexdigest(), exitCode=0)
            for field, header in (("etag", "ETag"), ("lastModified", "Last-Modified")):
                value = response.headers.get(header)
                if value and len(value) <= 1000 and "\n" not in value and "\r" not in value:
                    output[field] = value
    except HTTPError as error:
        output["httpStatus"] = error.code
        retry_after = error.headers.get("Retry-After", "")
        if error.code in (429, 503) and 0 < len(retry_after) <= 100 and "\n" not in retry_after and "\r" not in retry_after:
            output["retryAfter"] = retry_after
        if error.code == 304:
            output.update(status="not_modified", exitCode=0)
        else:
            output["error"] = f"HTTP_{error.code}"
        error.close()
    except HTTPException:
        output["error"] = "TRUNCATED_RESPONSE"
    except (URLError, OSError):
        output["error"] = "FEED_UNAVAILABLE"
    except ValueError as error:
        reason = str(error)
        output["error"] = reason if re.fullmatch("[A-Z_]+", reason) else "INVALID_RESPONSE"
    return output


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", required=True)
    parser.add_argument("--etag")
    parser.add_argument("--last-modified")
    parser.add_argument("--original-links", action="store_true")
    result = collect(parser.parse_args())
    print(json.dumps(result, ensure_ascii=True))
    raise SystemExit(result["exitCode"])
