"""Account management shared by API-key text channels."""

import wb_api_channels
import wb_channels
import wb_minimax
import wb_settings
import wb_trae


def public_accounts(accounts_dir):
    accounts = {}
    for channel in wb_channels.CHANNELS:
        if channel.adapter == "minimax":
            config = wb_settings.minimax_config(accounts_dir)
            accounts[channel.realm] = wb_minimax.public_accounts(config)
        elif channel.adapter == "trae":
            config = wb_settings.trae_config(accounts_dir)
            accounts[channel.realm] = wb_trae.public_accounts(config)
        elif channel.adapter == "api_key":
            config = wb_settings.api_text_config(accounts_dir, channel.realm)
            accounts[channel.realm] = wb_api_channels.public_accounts(config)
    return accounts


def save_api_account(accounts_dir, patch):
    if not isinstance(patch, dict):
        raise ValueError("Channel account details must be an object")
    realm = patch.get("channel")
    config = wb_settings.set_api_text_account(accounts_dir, realm, patch.get("account"))
    return {realm: wb_api_channels.public_accounts(config)}


def balance(accounts_dir, realm, uid):
    channel = wb_channels.BY_REALM.get(realm)
    if channel is None or (not channel.balance and realm != "zhipu"):
        raise LookupError("Channel does not provide a balance query")
    if channel.adapter == "trae":
        config = wb_settings.trae_config(accounts_dir)
        account = next((row for row in config["accounts"] if row["uid"] == uid), None)
        if account is None:
            raise LookupError("Channel account was not found")
        return wb_trae.credits(config, account, accounts_dir)
    config = wb_settings.api_text_config(accounts_dir, realm)
    account = next((row for row in config["accounts"] if row["uid"] == uid), None)
    if account is None:
        raise LookupError("Channel account was not found")
    if realm == "zhipu":
        return wb_api_channels.zhipu_quota(account)
    return wb_api_channels.balance(realm, account)
