"""对话页的图片附件依赖网关原样保留 OpenAI vision parts。

对话页把图片压成 data URL，以 `{"type":"image_url","image_url":{"url":...}}`
随消息发出。网关的 sanitize / backfill / 空文本段修补会重写消息，一旦其中某一步
把非文本段丢掉，附件就会静默消失（模型只看到文字）。这个套件钉住这条链路：
图片段必须原样到达上游 body，文本段仍然走清洗。

Run with: python tests/_test_chat_image_parts.py
"""

import os
import sys
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

import wb_proxy


DATA_URL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lC7qNwAAAABJRU5ErkJggg=="


class ChatImagePartsTest(unittest.TestCase):
    def test_image_part_survives_with_text(self):
        body = wb_proxy.build_upstream_body({
            "model": "test-vision",
            "messages": [{
                "role": "user",
                "content": [
                    {"type": "text", "text": "描述这张图"},
                    {"type": "image_url", "image_url": {"url": DATA_URL}},
                ],
            }],
        })
        content = body["messages"][-1]["content"]
        self.assertIsInstance(content, list)
        images = [part for part in content if part.get("type") == "image_url"]
        self.assertEqual(len(images), 1)
        self.assertEqual(images[0]["image_url"]["url"], DATA_URL)
        texts = [part for part in content if part.get("type") == "text"]
        self.assertEqual(texts[0]["text"], "描述这张图")

    def test_image_only_message_keeps_its_part(self):
        body = wb_proxy.build_upstream_body({
            "model": "test-vision",
            "messages": [{
                "role": "user",
                "content": [{"type": "image_url", "image_url": {"url": DATA_URL}}],
            }],
        })
        content = body["messages"][-1]["content"]
        self.assertIsInstance(content, list)
        self.assertEqual(content[0]["type"], "image_url")
        self.assertEqual(content[0]["image_url"]["url"], DATA_URL)

    def test_plain_text_message_stays_a_string(self):
        body = wb_proxy.build_upstream_body({
            "model": "test-text",
            "messages": [{"role": "user", "content": "你好"}],
        })
        self.assertEqual(body["messages"][-1]["content"], "你好")


if __name__ == "__main__":
    unittest.main()
