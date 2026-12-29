import asyncio
import json
import logging
import os
import re
import webbrowser
from contextlib import asynccontextmanager
from datetime import datetime, timedelta
from html import unescape
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from threading import Thread
from urllib.parse import parse_qs, urlsplit
from uuid import UUID

import httpx
from dotenv import load_dotenv
from mcp import ClientSession, types
from mcp.client.auth import OAuthClientProvider
from mcp.client.streamable_http import streamable_http_client
from mcp.shared.auth import OAuthClientInformationFull, OAuthClientMetadata, OAuthToken

ROOT = Path(__file__).resolve().parent
SERVER = 'https://mcp.notion.com/mcp'
CALLBACK = 'http://127.0.0.1:8766/callback'
NOTION_ID = r'[0-9a-fA-F]{8}(?:-?[0-9a-fA-F]{4}){3}-?[0-9a-fA-F]{12}'
logger = logging.getLogger(__name__)


class NotionError(Exception):
    pass


def notion_id(reference):
    parsed = urlsplit(reference)
    text = parsed.path if parsed.scheme in ('http', 'https') else reference.removeprefix('collection://')
    match = re.search(rf'{NOTION_ID}/?$', text)
    if not match:
        raise NotionError('Use a Notion database or template link containing its page ID.')
    return str(UUID(match.group().rstrip('/')))


class OAuthStorage:
    @property
    def directory(self):
        configured = os.getenv('NOTION_OAUTH_DIR')
        return Path(configured) if configured else ROOT / '.notion-oauth'

    def modified_at(self, filename):
        return (self.directory / filename).stat().st_mtime

    def read(self, filename, model):
        try:
            return model.model_validate_json((self.directory / filename).read_text(encoding='utf-8'))
        except FileNotFoundError:
            return None

    def save(self, filename, model):
        self.directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        temporary = self.directory / f'{filename}.tmp'
        with os.fdopen(os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), 'w', encoding='utf-8') as file:
            file.write(model.model_dump_json())
        temporary.replace(self.directory / filename)

    async def get_tokens(self):
        return self.read('tokens.json', OAuthToken)

    async def set_tokens(self, tokens):
        self.save('tokens.json', tokens)

    async def get_client_info(self):
        return self.read('client.json', OAuthClientInformationFull)

    async def set_client_info(self, client_info):
        self.save('client.json', client_info)


async def require_authorization(_url):
    raise NotionError('Connect MJ Calendar by running the Notion authorization command in the README.')


async def require_callback():
    await require_authorization(None)


@asynccontextmanager
async def session(redirect=require_authorization, callback=None):
    token = os.getenv('NOTION_MCP_TOKEN', '').strip()
    if token:
        headers = {'Authorization': f'Bearer {token}'}
        auth = None
    else:
        headers = {}
        storage = OAuthStorage()
        stored = await storage.get_tokens()
        if callback is None and stored is None:
            await require_authorization(None)
        auth = OAuthClientProvider(
            SERVER,
            OAuthClientMetadata(client_name='Voice-to-Insight', redirect_uris=[CALLBACK],
                                grant_types=['authorization_code', 'refresh_token'],
                                response_types=['code'], token_endpoint_auth_method='none'),
            storage,
            redirect_handler=redirect,
            callback_handler=callback or require_callback,
        )
        if stored and stored.expires_in:
            # The SDK initializes expiry for new tokens but does not restore it on load.
            auth.context.token_expiry_time = storage.modified_at('tokens.json') + stored.expires_in
    async with httpx.AsyncClient(headers=headers, auth=auth, timeout=30) as http:
        async with streamable_http_client(SERVER, http_client=http) as (read, write, _):
            async with ClientSession(read, write, read_timeout_seconds=timedelta(seconds=30 if callback is None else 300)) as client:
                await client.initialize()
                yield client


async def call(client, tool, arguments):
    result = await client.call_tool(tool, arguments)
    if result.isError:
        raise NotionError(f'Notion rejected {tool}. Check access to MJ Calendar and its template and property names.')
    if result.structuredContent:
        return result.structuredContent
    for content in result.content:
        if isinstance(content, types.TextContent):
            try:
                return json.loads(content.text)
            except ValueError:
                return {'text': content.text}
    raise NotionError('Notion returned an empty tool response.')


def template_matches(section, name):
    matches = set()
    for body in re.findall(r'<templates\b[^>]*>(.*?)</templates>', section, re.S | re.I):
        for attributes, label in re.findall(r'<template\b([^>]*?)(?:/>|>(.*?)</template>)', body, re.S | re.I):
            named = re.search(r'\b(?:name|title)="([^"]*)"', attributes)
            title = (named.group(1) if named else re.sub(r'<[^>]+>', '', label)).strip()
            identifier = re.search(NOTION_ID, attributes)
            if identifier and unescape(title).casefold() == name.casefold():
                matches.add(notion_id(identifier.group()))
        for label, reference in re.findall(r'\[([^\]]+)\]\(([^)]+)\)', body):
            if unescape(label.strip()).casefold() == name.casefold():
                matches.add(notion_id(reference))
    return matches


async def destination(client, database, name):
    explicit_template = os.getenv('NOTION_TEMPLATE_LINK', '').strip()
    info = await call(client, 'notion-fetch', {'id': database})
    text = info.get('text', '')
    sources = re.findall(r'<data-source\b[^>]*\burl="(collection://[^"]+)"[^>]*>(.*?)</data-source>', text, re.S | re.I)
    if explicit_template:
        template = notion_id(explicit_template)
        matches = {notion_id(source) for source, section in sources if template.replace('-', '') in section.replace('-', '')}
        matches = matches or {notion_id(source) for source, _ in sources}
        if len(matches) > 1:
            raise NotionError('The template could not be tied to one data source in this database.')
        parent = {'data_source_id': matches.pop()} if matches else {'database_id': database}
        return parent, template

    if sources:
        matches = {(notion_id(source), template) for source, section in sources for template in template_matches(section, name)}
    else:
        matches = {(None, template) for template in template_matches(text, name)}
    if len(matches) != 1:
        raise NotionError(f'Notion could not identify exactly one template named “{name}”. Create it in MJ Calendar and put its link in NOTION_TEMPLATE_LINK.')
    source, template = matches.pop()
    parent = {'data_source_id': source} if source else {'database_id': database}
    return parent, template


class NotionCalendar:
    def __init__(self, database_link):
        self.database_link = database_link
        self.lock = asyncio.Lock()

    async def create(self, task, due):
        name = os.getenv('NOTION_TEMPLATE_NAME') or 'Voice-to-Insight Task'
        database = notion_id(self.database_link)
        async with self.lock, session() as client:
            parent, template = await destination(client, database, name)
            properties = {os.getenv('NOTION_TITLE_PROPERTY') or 'Name': task}
            if due is not None:
                field = os.getenv('NOTION_DATE_PROPERTY') or 'Date'
                properties[f'date:{field}:start'] = due.isoformat()
                properties[f'date:{field}:is_datetime'] = int(isinstance(due, datetime))
            try:
                created = await call(client, 'notion-create-pages', {
                    'parent': parent,
                    'pages': [{'template_id': template, 'properties': properties}],
                })
            except NotionError:
                raise
            except Exception as error:
                raise NotionError('Notion did not confirm creation. Check MJ Calendar before submitting the task again.') from error
            pages = created.get('pages') or []
            if len(pages) != 1 or not pages[0].get('id'):
                raise NotionError('Notion did not return a page ID. Check MJ Calendar before submitting the task again.')
            return 'https://www.notion.so/' + notion_id(pages[0]['id']).replace('-', '')


class NotionAPICalendar:
    """Use an internal integration scoped to the hosted demo data source."""

    def __init__(self, token):
        self.headers = {'Authorization': f'Bearer {token}', 'Notion-Version': '2026-12-01'}
        self.source = notion_id(os.getenv('NOTION_DATA_SOURCE_ID', '').strip())
        template = os.getenv('NOTION_TEMPLATE_LINK', '').strip()
        self.template = notion_id(template) if template else None

    def client(self):
        return httpx.AsyncClient(base_url='https://api.notion.com/v1/', headers=self.headers, timeout=30)

    @staticmethod
    def checked(response):
        if response.status_code == 401:
            raise NotionError('Notion rejected the integration key. Check the server secret.')
        if response.status_code in (403, 404):
            raise NotionError('The Notion integration needs access to the demo calendar and its data source.')
        if response.is_error:
            logger.warning('Notion API returned HTTP %s', response.status_code)
            raise NotionError('Notion could not save the task. Check the demo calendar properties and template.')
        return response.json()

    async def verify(self):
        async with self.client() as client:
            source = self.checked(await client.get(f'data_sources/{self.source}'))
            properties = source.get('properties', {})
            for name, kind in ((os.getenv('NOTION_TITLE_PROPERTY') or 'Name', 'title'),
                               (os.getenv('NOTION_DATE_PROPERTY') or 'Date', 'date')):
                if properties.get(name, {}).get('type') != kind:
                    raise NotionError(f'The demo calendar needs a {kind} property named {name}.')
            if self.template:
                response = await client.get(f'data_sources/{self.source}/templates')
                listing = self.checked(response)
                if not any(notion_id(item['id']) == self.template for item in listing.get('templates', [])):
                    raise NotionError('The selected Notion template was not found in the demo calendar.')

    async def create(self, task, due):
        properties = {os.getenv('NOTION_TITLE_PROPERTY') or 'Name': {'title': [{'text': {'content': task}}]}}
        if due is not None:
            properties[os.getenv('NOTION_DATE_PROPERTY') or 'Date'] = {'date': {'start': due.isoformat()}}
        body = {'parent': {'type': 'data_source_id', 'data_source_id': self.source}, 'properties': properties}
        if self.template:
            body['template'] = {'type': 'template_id', 'template_id': self.template}
        try:
            async with self.client() as client:
                page = self.checked(await client.post('pages', json=body))
        except (httpx.TransportError, ValueError) as error:
            raise NotionError('Notion did not confirm creation. Check the demo calendar before submitting again.') from error
        if not page.get('id'):
            raise NotionError('Notion did not return a page ID. Check the demo calendar before submitting again.')
        return 'https://www.notion.so/' + notion_id(page['id']).replace('-', '')


def calendar_connection():
    api_token = os.getenv('NOTION_API_TOKEN', '').strip()
    if api_token:
        return NotionAPICalendar(api_token)
    database = os.getenv('NOTION_DATABASE_LINK', '').strip()
    return NotionCalendar(database) if database else None


async def authorize():
    loop = asyncio.get_running_loop()
    response = loop.create_future()

    def receive(params):
        if not response.done():
            response.set_result(params)

    class Callback(BaseHTTPRequestHandler):
        def do_GET(self):
            url = urlsplit(self.path)
            if url.path != '/callback':
                self.send_error(404)
                return
            loop.call_soon_threadsafe(receive, parse_qs(url.query))
            self.send_response(200)
            self.send_header('Content-Type', 'text/plain; charset=utf-8')
            self.end_headers()
            self.wfile.write(b'Return to the Voice-to-Insight terminal to check authorization.')

        def log_message(self, *_):
            pass

    async def redirect(url):
        print('Approve Voice-to-Insight in the Notion browser window.', flush=True)
        await asyncio.to_thread(webbrowser.open, url)

    async def callback():
        params = await asyncio.wait_for(response, timeout=290)
        if 'code' not in params:
            raise NotionError('Notion authorization was declined.')
        return params['code'][0], params.get('state', [None])[0]

    with HTTPServer(('127.0.0.1', 8766), Callback) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            async with session(redirect, callback) as client:
                database = os.getenv('NOTION_DATABASE_LINK', '').strip()
                if database:
                    await destination(client, notion_id(database), os.getenv('NOTION_TEMPLATE_NAME') or 'Voice-to-Insight Task')
                print('Connected to Notion MCP. No task entry was created.')
        finally:
            await asyncio.to_thread(server.shutdown)
            thread.join()


if __name__ == '__main__':
    load_dotenv(ROOT / '.env')
    try:
        if os.getenv('NOTION_API_TOKEN', '').strip():
            asyncio.run(calendar_connection().verify())
            print('Connected to the Notion API. No task entry was created.')
        else:
            asyncio.run(authorize())
    except Exception as error:
        while isinstance(error, BaseExceptionGroup) and len(error.exceptions) == 1:
            error = error.exceptions[0]
        raise SystemExit(str(error) if isinstance(error, NotionError) else f'Could not connect to Notion MCP ({type(error).__name__}).') from None
