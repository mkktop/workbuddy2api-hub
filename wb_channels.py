"""Canonical text-channel definitions shared by routing, settings and the panel."""

from collections import namedtuple


class Channel(namedtuple("ChannelFields", (
        "realm", "route_id", "label", "short_label", "adapter", "billing", "control", "route_priority",
        "account_help", "quota_url", "balance"), defaults=("", "", False))):
    __slots__ = ()

    @property
    def settings_default(self):
        return self.adapter == "workbuddy"

    @property
    def api_catalog(self):
        return self.adapter in ("minimax", "api_key", "trae")

    def panel_entry(self):
        return {"realm": self.realm, "route_id": self.route_id,
                "label": self.label, "short_label": self.short_label,
                "adapter": self.adapter, "billing": self.billing, "control": self.control,
                "settings_default": self.settings_default, "api_catalog": self.api_catalog,
                "account_help": self.account_help, "quota_url": self.quota_url, "balance": self.balance}


CHANNELS = (
    Channel("intl", "wb-intl", "WorkBuddy 国际版", "国际版", "workbuddy", "credits", "Intl", 1),
    Channel("cn", "wb-cn", "WorkBuddy 国内版", "国内版", "workbuddy", "credits", "Cn", 0),
    Channel("minimax", "minimax", "MiniMax", "MiniMax", "minimax", "subscription", "MiniMax", 3),
    Channel("codearts", "codearts", "CodeArts", "CodeArts", "codearts", "credits", "Codearts", 2),
    Channel("zhipu", "zhipu", "智谱编程套餐", "智谱编程套餐", "api_key", "subscription", "Zhipu", 4,
            account_help="使用智谱中国站个人或团队编程套餐的 API Key。",
            quota_url="https://www.bigmodel.cn/coding-plan/personal/usage"),
    Channel("deepseek", "deepseek", "DeepSeek API", "DeepSeek API", "api_key", "metered", "DeepSeek", 5,
            account_help="使用 DeepSeek 开放平台的 API Key，调用按官方 API 用量结算。", balance=True),
    Channel("trae", "trae", "Trae CN", "Trae", "trae", "credits", "Trae", 6,
            account_help="使用 Trae CN 账号的 Cloud-IDE-JWT 与 refresh token；模型与额度按 Trae 账号结算。",
            quota_url="https://www.trae.cn/", balance=True),
    Channel("loomy", "loomy", "Loomy", "Loomy", "api_key", "credits", "Loomy", 7,
            account_help="填写自己账号的 Loomy session。会话过期后请编辑账号并更新凭证。", balance=True),
)

BY_REALM = {channel.realm: channel for channel in CHANNELS}
BY_ROUTE = {channel.route_id: channel for channel in CHANNELS}
REALMS = tuple(BY_REALM)
API_KEY_REALMS = tuple(channel.realm for channel in CHANNELS if channel.adapter == "api_key")
API_CATALOG_REALMS = tuple(channel.realm for channel in CHANNELS if channel.api_catalog)
API_CATALOG_ROUTES = frozenset(channel.route_id for channel in CHANNELS if channel.api_catalog)
EXTERNAL_PRICE_REALMS = tuple(channel.realm for channel in CHANNELS
                              if channel.adapter in ("codearts", "api_key", "trae"))
UNPRICED_POLICIES = frozenset(realm + ":unpriced" for realm in EXTERNAL_PRICE_REALMS)


def panel_catalog():
    return [channel.panel_entry() for channel in CHANNELS]
