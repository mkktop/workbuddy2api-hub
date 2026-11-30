async function loadSettings(showToast, opts){
  try {
    const data = await getJSON('/settings');
    applyOutboundTlsStatus(data.outbound_tls);
    const pwdState = document.getElementById('setPwdState');
    if(pwdState){
      pwdState.textContent = data.panel_password_is_default ? '(当前为默认密码)' : '(已自定义)';
      pwdState.style.color = data.panel_password_is_default ? 'var(--warn)' : 'var(--accent2)';
    }
    const keyState = document.getElementById('setKeyState');
    if(keyState){
      const count = (data.api_keys || []).filter(k => k.enabled).length;
      keyState.textContent = count ? ('(' + count + ' 个生效)') : '(当前不校验)';
      keyState.style.color = count ? 'var(--accent2)' : 'var(--dim)';
    }

    applyLimits(data);
    applyUiLanguageSelect(data.ui_language || 'zh');

    // 账号区折叠：服务端没存过、存坏了，或后端根本没这个字段，都按展开算。
    applyAccountsCollapsed(data.accounts_collapsed === true);
    // 「(切换前)」行开关同理：只有明确存过 true 才收起，其余都照常显示。
    applyKeyBeforeHidden(data.key_before_hidden === true);
    // 顶部页签显示：字段缺失或存坏了都按「全部显示」算，见 normaliseHiddenPages。
    applyHiddenPages(data.hidden_pages);
    applyMediaSettings(data.media, data);
    renderChannelSettings(data.channels);
    renderMiniMaxPlan(data.minimax, data.minimax_accounts);
    window.API_CHANNEL_ACCOUNTS = data.api_channel_accounts || {};
    window.TRAE_CONFIG = data.trae || {enabled: false, accounts: []};
    window.TRAE_ACCOUNTS = data.trae_accounts || [];
    renderApiChannelAccounts(window.VIEW_REALM);
    renderTraeAccounts(window.VIEW_REALM);

    // 面板窗口限高：字段缺失（后端旧一点）或存坏了都按默认 640px 算，0 = 不限。
    // 坏值回落默认状态这条口径与「顶部页签显示」「账号区折叠」一致，见
    // wb_settings.section_max_height 与 applyWinMaxHeight。
    const rawWinMax = data.section_max_height;
    const winMax = (typeof rawWinMax === 'number' && Number.isFinite(rawWinMax) && rawWinMax >= 0)
      ? rawWinMax : 640;
    applyWinMaxHeight(winMax);
    const winMaxInput = document.getElementById('setWinMaxHeight');
    if(winMaxInput) winMaxInput.value = String(Math.round(winMax));

      const creditsHoursInput = document.getElementById('setCreditsRefreshHours');
      if(creditsHoursInput && data.credits_refresh_hours !== undefined){
        creditsHoursInput.value = String(Number(data.credits_refresh_hours || 0));
      }

      const pricingOn = data.pricing_enabled !== false;
      const pricingEnabledInput = document.getElementById('setPricingEnabled');
      if(pricingEnabledInput) pricingEnabledInput.checked = pricingOn;
      applyPricingEnabled(pricingOn);
      const pricingMinutes = Number(data.pricing_refresh_minutes || 0);
      const pricingInput = document.getElementById('setPricingMinutes');
      if(pricingInput) pricingInput.value = String(pricingMinutes);
      const pricingState = document.getElementById('setPricingState');
      if(pricingState){
        pricingState.textContent = pricingMinutes > 0 ? ('(每 ' + pricingMinutes + ' 分钟)') : '(未启用)';
        pricingState.style.color = pricingMinutes > 0 ? 'var(--accent2)' : 'var(--dim)';
      }
      const variantOn = data.pricing_variant_inherit !== false;
      const variantInput = document.getElementById('setPricingVariant');
      if(variantInput) variantInput.checked = variantOn;
      // 关闭时不去拉 /pricing：取价与未定价清单都没有意义，省掉这一趟。
      if(pricingOn){
        if(!opts?.deferSecondary) loadPricingStatus();
      } else {
        const meta = document.getElementById('setPricingMeta');
        if(meta) meta.textContent = '　价估算已关闭，未取价也不计费。';
        const cur = document.getElementById('setPricingCurrent');
        if(cur) cur.innerHTML = '';
        const gaps = document.getElementById('setPricingGaps');
        if(gaps) gaps.innerHTML = '';
      }
      window.CURRENT_SETTINGS = data;
    
    const autoSwitch = data.auto_switch_product === true;
      const anthropicMsg = data.enable_anthropic_messages === true;
      const modelAliases = data.model_aliases && typeof data.model_aliases === 'object' ? data.model_aliases : {};
      window.MODEL_ALIASES = modelAliases;
      const modelAliasesEnabled = data.model_aliases_enabled === true;
      window.MODEL_ALIASES_ENABLED = modelAliasesEnabled;
      const modelAliasesEnabledInput = document.getElementById('setModelAliasesEnabled');
      if(modelAliasesEnabledInput) modelAliasesEnabledInput.checked = modelAliasesEnabled;
      const modelAliasesEnabledState = document.getElementById('setModelAliasesEnabledState');
      if(modelAliasesEnabledState){
        modelAliasesEnabledState.textContent = modelAliasesEnabled ? '(已启用)' : '(未启用)';
        modelAliasesEnabledState.style.color = modelAliasesEnabled ? 'var(--accent2)' : 'var(--dim)';
      }
      // 「对外名称」列是这份表的唯一入口（模型清单里行内编辑）。表重画时从
      // window.MODEL_ALIASES 取值，所以这里改完要重画一次，否则刚保存的名称要
      // 等下一次 loadModels 才显示出来。清单还没到时不必画（首屏那条 loadModels
      // 会负责），否则会先闪一下「暂无可用模型」。
      if(typeof renderAvailableModels === 'function' && window.MODELS_DATA && window.MODELS_DATA.length){
        renderAvailableModels();
      }
      const filterModelsByKey = data.filter_models_by_key === true;
      const reasoningEffortMap = data.reasoning_effort_map !== false;
      const reasoningEffortMapInput = document.getElementById('setReasoningEffortMap');
      if(reasoningEffortMapInput) reasoningEffortMapInput.checked = reasoningEffortMap;
      const reasoningEffortMapState = document.getElementById('setReasoningEffortMapState');
      if(reasoningEffortMapState){
        reasoningEffortMapState.textContent = reasoningEffortMap ? '(已启用)' : '(未启用)';
        reasoningEffortMapState.style.color = reasoningEffortMap ? 'var(--accent2)' : 'var(--dim)';
      }
      const filterModelsByKeyInput = document.getElementById('setFilterModelsByKey');
      if(filterModelsByKeyInput) filterModelsByKeyInput.checked = filterModelsByKey;
      const filterModelsByKeyState = document.getElementById('setFilterModelsByKeyState');
      if(filterModelsByKeyState){
        filterModelsByKeyState.textContent = filterModelsByKey ? '(已启用)' : '(未启用)';
        filterModelsByKeyState.style.color = filterModelsByKey ? 'var(--accent2)' : 'var(--dim)';
      }
      const modelsOnlyAvailable = data.models_only_available === true;
      const modelsOnlyAvailableInput = document.getElementById('setModelsOnlyAvailable');
      if(modelsOnlyAvailableInput) modelsOnlyAvailableInput.checked = modelsOnlyAvailable;
      const modelsOnlyAvailableState = document.getElementById('setModelsOnlyAvailableState');
      if(modelsOnlyAvailableState){
        modelsOnlyAvailableState.textContent = modelsOnlyAvailable ? '(已启用)' : '(未启用)';
        modelsOnlyAvailableState.style.color = modelsOnlyAvailable ? 'var(--accent2)' : 'var(--dim)';
      }
      const anthropicMsgInput = document.getElementById('setAnthropicMessages');
      if(anthropicMsgInput) anthropicMsgInput.checked = anthropicMsg;
      const anthropicMsgState = document.getElementById('setAnthropicMessagesState');
      if(anthropicMsgState){
        anthropicMsgState.textContent = anthropicMsg ? '(已启用)' : '(未启用)';
        anthropicMsgState.style.color = anthropicMsg ? 'var(--accent2)' : 'var(--dim)';
      }
      const autoSwitchInput = document.getElementById('setAutoSwitch');
      if(autoSwitchInput) autoSwitchInput.checked = autoSwitch;
      const autoSwitchState = document.getElementById('setAutoSwitchState');
      if(autoSwitchState){
        autoSwitchState.textContent = autoSwitch ? '(已启用)' : '(未启用)';
        autoSwitchState.style.color = autoSwitch ? 'var(--accent2)' : 'var(--dim)';
      }
      const autoSwitchProducts = Array.isArray(data.auto_switch_products)
        ? data.auto_switch_products : ['workbuddy', 'vscode', 'cli'];
      [['setAutoSwitchWB', 'workbuddy'], ['setAutoSwitchVSC', 'vscode'],
       ['setAutoSwitchCLI', 'cli']].forEach(function(pair){
        const input = document.getElementById(pair[0]);
        if(input) input.checked = autoSwitchProducts.indexOf(pair[1]) >= 0;
      });
      IDENTITY_VERSION_DEFAULTS = (data.identity_version_defaults && typeof data.identity_version_defaults === 'object')
        ? data.identity_version_defaults : {};
      IDENTITY_VERSION_CURRENT = (data.identity && data.identity.versions && typeof data.identity.versions === 'object')
        ? data.identity.versions : {};
      renderIdentityVersions();
      const privateData = (data.identity && data.identity.private_data) || 'auto';
      const privateDataInput = document.getElementById('setPrivateData');
      if(privateDataInput) privateDataInput.value = privateData;
      const privateDataState = document.getElementById('setPrivateDataState');
      if(privateDataState){
        privateDataState.textContent = privateData === 'auto'
          ? '(跟随身份默认)' : ('(' + privateData + ')');
        privateDataState.style.color = privateData === 'auto'
          ? 'var(--dim)' : 'var(--accent2)';
      }
      const dailyActivity = data.daily_activity !== false;
      const dailyActivityInput = document.getElementById('setDailyActivity');
      if(dailyActivityInput){
        dailyActivityInput.checked = dailyActivity;
        // 只有真读到过 /settings 才允许保存时带上总开关（见 saveDailyChatModule）。
        dailyActivityInput.dataset.loaded = '1';
      }
      const dailyActivityState = document.getElementById('setDailyActivityState');
      if(dailyActivityState){
        dailyActivityState.textContent = dailyActivity ? '(已启用)' : '(未启用)';
        dailyActivityState.style.color = dailyActivity ? 'var(--accent2)' : 'var(--dim)';
      }
      const dailyWeb = data.daily_chat_web !== false;
      const dailyWebInput = document.getElementById('setDailyChatWeb');
      if(dailyWebInput) dailyWebInput.checked = dailyWeb;
      const dailyWebState = document.getElementById('setDailyChatWebState');
      if(dailyWebState){
        dailyWebState.textContent = dailyWeb ? '(已启用)' : '(仅桌面端对话)';
        dailyWebState.style.color = dailyWeb ? 'var(--accent2)' : 'var(--dim)';
      }
      // ① 时段：显式时段优先；留空时后端每天随机抽两个（间隔 12 小时）。
      const scheduleCfg = (data.schedule && typeof data.schedule === 'object') ? data.schedule : {};
      renderBuddyCheckinSchedule(scheduleCfg.buddy_checkin);
      const dailyChatTimes = Array.isArray(scheduleCfg.daily_chat) ? scheduleCfg.daily_chat : [];
      renderDailyChatTimes(dailyChatTimes);
      const dailyChatEffective = Array.isArray(scheduleCfg.daily_chat_effective)
        ? scheduleCfg.daily_chat_effective : [];
      const dailyChatEffectiveEl = document.getElementById('setDailyChatEffective');
      if(dailyChatEffectiveEl){
        dailyChatEffectiveEl.textContent = dailyChatEffective.length
          ? (dailyChatEffective.join(' / ') + (scheduleCfg.daily_chat_random ? '（随机）' : ''))
          : '-';
      }
      // ② 候选模型：有序，第一个是首选。
      const dailyChatPreferFlash = data.daily_chat_prefer_flash !== false;
      applyDailyChatPreferFlash(dailyChatPreferFlash);
      renderDailyChatModelList(Array.isArray(data.daily_chat_models) ? data.daily_chat_models : []);
      // ③ 预算：单账号总预算、单轮上限、并发、建会话退避。
      const dailyChatBudgetDefault = Number(data.daily_chat_budget_default || 600);
      const dailyChatBudget = Number(data.daily_chat_budget != null
        ? data.daily_chat_budget : dailyChatBudgetDefault);
      const dailyChatBudgetInput = document.getElementById('setDailyChatBudget');
      if(dailyChatBudgetInput){
        dailyChatBudgetInput.value = String(dailyChatBudget);
        dailyChatBudgetInput.max = String(Number(data.daily_chat_budget_max || 7200));
      }
      const dailyChatTurnDefault = Number(data.daily_chat_web_timeout_default || 120);
      const dailyChatTurn = Number(data.daily_chat_web_timeout || dailyChatTurnDefault);
      const dailyChatTurnInput = document.getElementById('setDailyChatTurnTimeout');
      if(dailyChatTurnInput){
        dailyChatTurnInput.value = String(dailyChatTurn);
        dailyChatTurnInput.max = String(Number(data.daily_chat_web_timeout_max || 3600));
      }
      const dailyChatConcurrency = Number(data.daily_chat_web_concurrency || 1);
      const dailyChatConcurrencyInput = document.getElementById('setDailyChatWebConcurrency');
      if(dailyChatConcurrencyInput) dailyChatConcurrencyInput.value = String(dailyChatConcurrency);
      // 建会话阶段失败的退避：0 表示不退避，所以不能用 || 兜底。
      const dailyChatBackoffDefault = Number(
        data.daily_chat_web_retry_backoff_default != null
          ? data.daily_chat_web_retry_backoff_default : 5);
      const dailyChatBackoff = Number(
        data.daily_chat_web_retry_backoff != null
          ? data.daily_chat_web_retry_backoff : dailyChatBackoffDefault);
      const dailyChatBackoffInput = document.getElementById('setDailyChatWebRetryBackoff');
      if(dailyChatBackoffInput){
        dailyChatBackoffInput.value = String(dailyChatBackoff);
        dailyChatBackoffInput.max = String(Number(data.daily_chat_web_retry_backoff_max || 60));
      }
      const dailyChatCatchup = data.daily_chat_startup_catchup !== false;
      const dailyChatCatchupInput = document.getElementById('setDailyChatStartupCatchup');
      if(dailyChatCatchupInput) dailyChatCatchupInput.checked = dailyChatCatchup;
      const dailyChatCatchupState = document.getElementById('setDailyChatStartupCatchupState');
      if(dailyChatCatchupState){
        dailyChatCatchupState.textContent = dailyChatCatchup ? '(已启用)' : '(关闭)';
        dailyChatCatchupState.style.color = dailyChatCatchup ? 'var(--accent2)' : 'var(--dim)';
      }
      const dailyChatActivityFallback = data.daily_chat_web_fallback_activity === true;
      const dailyChatActivityFallbackInput = document.getElementById('setDailyChatActivityFallback');
      if(dailyChatActivityFallbackInput) dailyChatActivityFallbackInput.checked = dailyChatActivityFallback;
      const dailyChatActivityFallbackState = document.getElementById('setDailyChatActivityFallbackState');
      if(dailyChatActivityFallbackState){
        dailyChatActivityFallbackState.textContent = dailyChatActivityFallback ? '(已启用)' : '(关闭)';
        dailyChatActivityFallbackState.style.color = dailyChatActivityFallback ? 'var(--accent2)' : 'var(--dim)';
      }
      const dailyWebRandomPrompt = data.daily_chat_web_random_prompt === true;
      const dailyWebRandomPromptInput = document.getElementById('setDailyChatRandomPrompt');
      if(dailyWebRandomPromptInput) dailyWebRandomPromptInput.checked = dailyWebRandomPrompt;
      PROMPT_PICKER_BUILTIN = Array.isArray(data.daily_chat_web_builtin_prompts)
        ? data.daily_chat_web_builtin_prompts.slice() : [];
      window.DAILY_CHAT_PROMPTS_STORED = Array.isArray(data.daily_chat_web_prompts)
        ? data.daily_chat_web_prompts.slice() : [];
      updatePromptPickerState();
      const dailyWebRandomPromptState = document.getElementById('setDailyChatRandomPromptState');
      if(dailyWebRandomPromptState){
        dailyWebRandomPromptState.textContent = dailyWebRandomPrompt
          ? ('已启用 · ' + (window.DAILY_CHAT_PROMPTS_STORED.length
              ? window.DAILY_CHAT_PROMPTS_STORED.length + ' 条候选'
              : '默认全部内置 300 条'))
          : '(未启用 · 固定发 Hi)';
        dailyWebRandomPromptState.style.color = dailyWebRandomPrompt
          ? 'var(--accent2)' : 'var(--dim)';
      }
      const promptCfg = (data.prompt && typeof data.prompt === 'object') ? data.prompt : {};
      const promptMode = ['passthrough', 'append', 'custom'].indexOf(promptCfg.mode) >= 0
        ? promptCfg.mode : 'passthrough';
      const promptModeInput = document.getElementById('setGlobalPromptMode');
      if(promptModeInput) promptModeInput.value = promptMode;
      const promptTextInput = document.getElementById('setGlobalPromptText');
      if(promptTextInput) promptTextInput.value = promptCfg.text || '';
      const promptState = document.getElementById('setGlobalPromptState');
      if(promptState){
        promptState.textContent = promptMode === 'passthrough' ? '(透传)'
          : (promptMode === 'append' ? '(追加)' : '(替换)');
        promptState.style.color = promptMode === 'passthrough'
          ? 'var(--dim)' : 'var(--accent2)';
      }
      const localWeb = data.local_web_tools === true;
      const localWebInput = document.getElementById('setLocalWebTools');
      if(localWebInput) localWebInput.checked = localWeb;
      const localWebState = document.getElementById('setLocalWebToolsState');
      if(localWebState){
        localWebState.textContent = localWeb ? '(已启用)' : '(直通)';
        localWebState.style.color = localWeb ? 'var(--accent2)' : 'var(--dim)';
      }
      const gateway = (data.web_gateway && typeof data.web_gateway === 'object') ? data.web_gateway : {};
      window.__wbGateway = gateway;
      const gwState = document.getElementById('setWebGatewayState');
      if(gwState){
        gwState.textContent = gateway.enabled ? '(已启用)' : '(关闭)';
        gwState.style.color = gateway.enabled ? 'var(--accent2)' : 'var(--dim)';
      }
      const gwBox = document.getElementById('setWebGateway');
      if(gwBox) gwBox.checked = gateway.enabled === true;
      const gwProtocols = Array.isArray(gateway.inject_protocols) ? gateway.inject_protocols : [];
      const gwAnth = document.getElementById('setInjectAnthropic');
      if(gwAnth) gwAnth.checked = gwProtocols.indexOf('anthropic') >= 0;
      const gwResp = document.getElementById('setInjectResponses');
      if(gwResp) gwResp.checked = gwProtocols.indexOf('responses') >= 0;
      const gwGemini = document.getElementById('setInjectGemini');
      if(gwGemini) gwGemini.checked = gwProtocols.indexOf('gemini') >= 0;
      const gwMode = document.getElementById('setWebSearchMode');
      if(gwMode) gwMode.value = gateway.web_search_mode || 'multi';
      const gwPick = (list, name) => (Array.isArray(list) ? list : []).filter(x => x && x.name === name)[0] || {};
      const gwSearchWb = gwPick(gateway.search_providers, 'workbuddy');
      const gwSearchLocal = gwPick(gateway.search_providers, 'local-engines');
      const gwFetchWb = gwPick(gateway.fetch_providers, 'workbuddy');
      const gwFetchLocal = gwPick(gateway.fetch_providers, 'local-http');
      const gwSearchWbBox = document.getElementById('setSearchWorkbuddy');
      if(gwSearchWbBox) gwSearchWbBox.checked = !!gwSearchWb.enabled;
      const gwSearchLocalBox = document.getElementById('setSearchLocal');
      if(gwSearchLocalBox) gwSearchLocalBox.checked = !!gwSearchLocal.enabled;
      const gwFetchWbBox = document.getElementById('setFetchWorkbuddy');
      if(gwFetchWbBox) gwFetchWbBox.checked = !!gwFetchWb.enabled;
      const gwFetchLocalBox = document.getElementById('setFetchLocal');
      if(gwFetchLocalBox) gwFetchLocalBox.checked = !!gwFetchLocal.enabled;
      const gwRealm = document.getElementById('setWorkbuddyRealm');
      if(gwRealm) gwRealm.value = gwSearchWb.realm || 'all';
      loadWebGatewayAccounts(gwSearchWb.allowed_uids);
      const remainingPriority = data.remaining_priority_enabled === true;
      const remainingPriorityInput = document.getElementById('setRemainingPriority');
      if(remainingPriorityInput) remainingPriorityInput.checked = remainingPriority;
      const remainingPriorityState = document.getElementById('setRemainingPriorityState');
      if(remainingPriorityState){
        remainingPriorityState.textContent = remainingPriority ? '(已启用)' : '(未启用)';
        remainingPriorityState.style.color = remainingPriority ? 'var(--accent2)' : 'var(--dim)';
      }
      const realmFallback = data.realm_fallback_enabled === true;
      const realmFallbackInput = document.getElementById('setRealmFallback');
      if(realmFallbackInput) realmFallbackInput.checked = realmFallback;
      const realmFallbackState = document.getElementById('setRealmFallbackState');
      if(realmFallbackState){
        realmFallbackState.textContent = realmFallback ? '(已启用)' : '(未启用)';
        realmFallbackState.style.color = realmFallback ? 'var(--accent2)' : 'var(--dim)';
      }
      const windowProbe = data.window_probe !== false;
      const windowProbeInput = document.getElementById('setWindowProbe');
      if(windowProbeInput) windowProbeInput.checked = windowProbe;
      const windowProbeState = document.getElementById('setWindowProbeState');
      if(windowProbeState){
        windowProbeState.textContent = windowProbe ? '(已启用)' : '(未启用)';
        windowProbeState.style.color = windowProbe ? 'var(--accent2)' : 'var(--dim)';
      }
      const egressBackoff = data.egress_backoff_enabled === true;
      const egressBackoffInput = document.getElementById('setEgressBackoff');
      if(egressBackoffInput) egressBackoffInput.checked = egressBackoff;
      const egressBackoffState = document.getElementById('setEgressBackoffState');
      if(egressBackoffState){
        egressBackoffState.textContent = egressBackoff ? '(已启用)' : '(未启用)';
        egressBackoffState.style.color = egressBackoff ? 'var(--accent2)' : 'var(--dim)';
      }
      const poolSeparation = data.pool_separation_enabled === true;
      const poolSeparationEffective = data.pool_separation_effective === true;
      const poolSeparationInput = document.getElementById('setPoolSeparation');
      if(poolSeparationInput) poolSeparationInput.checked = poolSeparation;
      const poolSeparationState = document.getElementById('setPoolSeparationState');
      if(poolSeparationState){
        if(poolSeparationEffective && !poolSeparation){
          poolSeparationState.textContent = '(已由环境变量 / 独立号池入口强制启用)';
          poolSeparationState.style.color = 'var(--warn)';
        } else {
          poolSeparationState.textContent = poolSeparation
            ? '(已启用)' : '(默认关闭：账号可同时服务文本与媒体)';
          poolSeparationState.style.color = poolSeparation ? 'var(--accent2)' : 'var(--dim)';
        }
      }
      applyPoolSeparationUi(poolSeparationEffective || poolSeparation);
      const holdSec = typeof data.restriction_hold_seconds === 'number' ? data.restriction_hold_seconds : 1800;
      const holdInput = document.getElementById('setRestrictionHoldSeconds');
      if(holdInput) holdInput.value = holdSec;
      const holdState = document.getElementById('setRestrictionHoldState');
      if(holdState){
        if(holdSec <= 0){
          holdState.textContent = '(已关闭熔断)';
          holdState.style.color = 'var(--dim)';
        } else {
          holdState.textContent = '(' + holdSec + 's 保护中)';
          holdState.style.color = 'var(--accent2)';
        }
      }
      const activeHolds = data.restriction_holds || {};
      const holdAlert = document.getElementById('restrictionHoldAlert');
      const holdDetails = document.getElementById('restrictionHoldDetails');
      const activeRealms = Object.keys(activeHolds).filter(function(k){ return activeHolds[k] > 0; });
      if(holdAlert && holdDetails){
        if(activeRealms.length > 0){
          const desc = activeRealms.map(function(r){
            const name = r === 'international' ? '国际版' : (r === 'domestic' ? '国内版' : r);
            return name + ' 剩余 ' + activeHolds[r] + ' 秒';
          }).join('，');
          holdDetails.textContent = '当前 ' + desc + ' 触发了连坐暂停';
          holdAlert.style.display = 'block';
        } else {
          holdAlert.style.display = 'none';
        }
      }
      const accountConcurrent = (typeof data.account_max_concurrent === 'number') ? data.account_max_concurrent : 0;
      const accountConcurrentInput = document.getElementById('setAccountConcurrent');
      if(accountConcurrentInput) accountConcurrentInput.value = accountConcurrent;
      const accountConcurrentState = document.getElementById('setAccountConcurrentState');
      if(accountConcurrentState){
        accountConcurrentState.textContent = accountConcurrent > 0 ? '(' + accountConcurrent + ' 个 / 账号)' : '(不限)';
        accountConcurrentState.style.color = accountConcurrent > 0 ? 'var(--accent2)' : 'var(--dim)';
      }
      const affinityStableKey = data.affinity_stable_key_enabled === true;
      const affinityStableKeyInput = document.getElementById('setAffinityStableKey');
      if(affinityStableKeyInput) affinityStableKeyInput.checked = affinityStableKey;
      const affinityStableKeyState = document.getElementById('setAffinityStableKeyState');
      if(affinityStableKeyState){
        affinityStableKeyState.textContent = affinityStableKey ? '(已启用)' : '(未启用)';
        affinityStableKeyState.style.color = affinityStableKey ? 'var(--accent2)' : 'var(--dim)';
      }
      SAVED_QUOTA_SCAN_MODELS = Array.isArray(data.quota_scan_models) ? data.quota_scan_models.slice() : [];
      QUOTA_SCAN_SELECTED = SAVED_QUOTA_SCAN_MODELS.slice();
      // 目录供设置页使用，直接打开其他页时等进入设置再取。
      if(!opts?.deferSecondary) await loadQuotaScanCatalog();
      renderQuotaScanModels();
      renderQuotaScanState(data);
      const maxPayload = document.getElementById('setMaxPayloadMB');
      if(maxPayload) maxPayload.value = data.max_payload_mb || Math.ceil((data.max_payload_bytes_effective || 16777216) / 1048576);
      // 上游响应头超时：没改过时后端给的就是默认 120，所以「等于 120」按默认态
      // 显示，只有被改过才标出实际秒数。
      const headerTimeout = (data.upstream || {}).header_timeout_seconds;
      const headerTimeoutInput = document.getElementById('setHeaderTimeout');
      if(headerTimeoutInput){
        headerTimeoutInput.value = (typeof headerTimeout === 'number') ? headerTimeout : 120;
      }
      const headerTimeoutState = document.getElementById('setHeaderTimeoutState');
      if(headerTimeoutState){
        const headerTimeoutDefault = (typeof headerTimeout !== 'number') || headerTimeout === 120;
        headerTimeoutState.textContent = headerTimeoutDefault ? '(默认 120 秒)' : '(' + headerTimeout + ' 秒)';
        headerTimeoutState.style.color = headerTimeoutDefault ? 'var(--dim)' : 'var(--accent2)';
      }
      applyDeviceTokenStatus(data.device_token_status);
      applyDesktopChatCompat(data.desktop_chat_compat === true);
      const logDbEnabled = data.log_db_enabled === true;
      const logDbEnabledInput = document.getElementById('setLogDbEnabled');
      if(logDbEnabledInput) logDbEnabledInput.checked = logDbEnabled;
      const logDbState = document.getElementById('setLogDbState');
      if(logDbState){
        logDbState.textContent = logDbEnabled ? '(已启用)' : '(未启用)';
        logDbState.style.color = logDbEnabled ? 'var(--accent2)' : 'var(--dim)';
      }
      fillCapInput('setLogDbMaxRows', data.log_db_max_rows);
      fillCapInput('setLogDbMaxDays', data.log_db_max_days);
      fillCapInputMB('setLogDbMaxMB', data.log_db_max_bytes);
      const tzBeijing = data.stats_tz_beijing === true;
      const tzInput = document.getElementById('setStatsTzBeijing');
      if(tzInput) tzInput.checked = tzBeijing;
      const tzState = document.getElementById('setTzState');
      if(tzState){
        tzState.textContent = tzBeijing ? '(北京时间 UTC+8)' : '(服务器时区)';
        tzState.style.color = tzBeijing ? 'var(--accent2)' : 'var(--dim)';
      }
    // Rebuild the editable rows, keeping stored values so an untouched field
    // is not accidentally blanked.
    API_KEY_ROWS = (data.api_keys || []).map(k => ({
      id: k.id || '',
      name: k.name || '',
      key: '',
      // The server keeps the stored value when a row comes back blank, so
      // leaving the field untouched will not wipe an existing key.
      stored_key: '',
      masked: k.masked || '',
      realm: k.realm || '',
      models: Array.isArray(k.models) ? k.models.slice() : [],
      accounts: Array.isArray(k.accounts) ? k.accounts.slice() : [],
      concurrency_limit: parseInt(k.concurrency_limit || 0, 10) || 0,
      daily_token_limit: parseInt(k.daily_token_limit || 0, 10) || 0,
      enabled: k.enabled !== false,
      created_at: k.created_at || '',
      _editing: false,
    }));
    window.API_KEY_ROWS = API_KEY_ROWS;
    DELETED_KEY_ROWS = (data.deleted_api_keys || []).map(k => ({
      id: k.id || '',
      name: k.name || '',
      realm: k.realm || '',
      created_at: k.created_at || '',
      deleted_at: k.deleted_at || '',
    }));
    renderKeyRows();
    renderCodeartsSettings(data.codearts);
    updateUI();
    const set = (id, value) => { const el = document.getElementById(id); if(el) el.textContent = value || '-'; };
    set('setProject', data.project);
    set('setVersion', data.version);
    set('setUpdateRepo', data.update_repository);
    set('setAccountsDir', data.accounts_dir);
    set('setUsageDir', data.usage_dir);
    set('setFile', data.settings_file);
    set('setSettingsFile', data.settings_file);
    // 更新状态来自 /updates 而不是 /settings，单独拉一次；它自带兜底，
    // 失败只写在自己的状态行里，不会把上面这些区块一起带走。
    loadUpdateStatus();
    // 备份份数走 /settings 的既有字段；备份列表与当前版本另有一份只读接口，
    // 拉不到时只影响「版本回退」卡片，不影响上面的更新卡片。
    const keepSelect = document.getElementById('setKeepBackups');
    if(keepSelect){
      keepSelect.value = String((typeof data.keep_backups === 'number') ? data.keep_backups : 1);
    }
    loadUpdateBackups();
    const updateProxy = document.getElementById('setUpdateProxySlot');
    if(updateProxy){
      const choices = Array.isArray(data.update_check_proxy_slots)
        ? data.update_check_proxy_slots : [];
      const current = String(data.update_check_proxy_slot || '');
      updateProxy.innerHTML = '<option value="">直连（不使用代理槽）</option>'
        + '<option value="__system__">根据系统代理（环境变量 / 系统设置）</option>'
        + choices.map(slot =>
            '<option value="' + esc(slot.id) + '">'
            + esc(slot.label || slot.id)
            + (slot.enabled === false ? '（已停用）' : '')
            + '</option>').join('');
      // A deleted slot must not remain visually selected as if it were active.
      updateProxy.value = (current === '__system__'
        || choices.some(slot => slot.id === current)) ? current : '';
    }
      // 用量聚合保留窗口：没改过时后端给的就是内置默认（小时层 48 / 日桶 32），
      // 所以「等于默认」按默认态显示，只有被调过才标出实际值。
      const usageKeep = data.usage || {};
      const usageHourKeep = usageKeep.hour_keep_hours;
      const usageDayKeep = usageKeep.day_keep_days;
      const usageHourInput = document.getElementById('setUsageHourKeep');
      if(usageHourInput){
        usageHourInput.value = (typeof usageHourKeep === 'number') ? usageHourKeep : 48;
      }
      const usageDayInput = document.getElementById('setUsageDayKeep');
      if(usageDayInput){
        usageDayInput.value = (typeof usageDayKeep === 'number') ? usageDayKeep : 32;
      }
      const usageKeepState = document.getElementById('setUsageKeepState');
      if(usageKeepState){
        const hourDefault = (typeof usageHourKeep !== 'number') || usageHourKeep === 48;
        const dayDefault = (typeof usageDayKeep !== 'number') || usageDayKeep === 32;
        const isDefault = hourDefault && dayDefault;
        usageKeepState.textContent = isDefault
          ? '(默认 48 小时 / 32 天)'
          : '(' + (typeof usageHourKeep === 'number' ? usageHourKeep : 48) + ' 小时 / '
              + (typeof usageDayKeep === 'number' ? usageDayKeep : 32) + ' 天)';
        usageKeepState.style.color = isDefault ? 'var(--dim)' : 'var(--accent2)';
      }
    if(showToast) toast('设置已刷新', 'ok');
  } catch(e) {
    if(showToast) toast('读取设置失败: ' + e.message, 'bad');
  }
}

function applyUiLanguageSelect(value){
  const select = document.getElementById('setUiLanguage');
  if(select) select.value = value || 'zh';
  const state = document.getElementById('setUiLanguageState');
  if(state){
    const label = value === 'zh-Hant' ? '(正體中文)' : (value === 'en' ? '(English)' : '(简体中文)');
    state.textContent = label;
    state.style.color = 'var(--dim)';
  }
}

async function saveUiLanguage(btn){
  const select = document.getElementById('setUiLanguage');
  const value = select ? select.value : 'zh';
  if(btn) btn.disabled = true;
  try {
    await postJSON('/settings/save', {ui_language: value});
    toast('实例默认语言已保存', 'ok');
    loadSettings();
  } catch(e) {
    toast('保存失败: ' + e.message, 'bad');
  } finally {
    if(btn) btn.disabled = false;
  }
}

function clearUiLanguageOverride(btn){
  try { localStorage.removeItem('wb-lang'); } catch(e){}
  if(btn) btn.disabled = true;
  location.reload();
}

async function savePanelPassword(btn){
  const cur = (document.getElementById('setPwdCurrent') || {}).value || '';
  const nw = (document.getElementById('setPwdNew') || {}).value || '';
  if(!cur || !nw){ toast('请填写当前密码和新密码', 'warn'); return; }
  btn.disabled = true;
  try {
    const data = await postJSON('/panel/password', {current: cur, new: nw});
    if(data.token){
      panelStoreToken(data.token, PANEL_REMEMBER);
    }
    document.getElementById('setPwdCurrent').value = '';
    document.getElementById('setPwdNew').value = '';
    toast('面板密码已更新', 'ok');
    const pwdState = document.getElementById('setPwdState');
    // 以服务端返回为准：如果保存落到另一个实例，界面上不能假装已生效。
    const usingDefault = (data.using_default_password !== undefined)
      ? !!data.using_default_password : (nw === 'admin');
    if(pwdState){
      pwdState.textContent = usingDefault ? '(当前为默认密码)' : '(已自定义)';
      pwdState.style.color = usingDefault ? 'var(--warn)' : 'var(--accent2)';
    }
  } catch(e) {
    if(isAuthError(e)) return;  // 会话真失效：闸门已经出来了，不再叠一条 toast
    const msg = String((e && e.message) || '');
    if(msg.indexOf('current password is wrong') >= 0){
      toast('当前密码不正确，密码未修改', 'bad');
    } else if(msg.indexOf('new password must be at least 4') >= 0){
      toast('新密码至少 4 位', 'bad');
    } else {
      toast('修改失败: ' + msg, 'bad');
    }
  } finally {
    btn.disabled = false;
  }
}

// ---- 限额（全局默认 + 可选分版本） -------------------------------------
// 五个护栏共用一张表：一列一个作用域。国际版/国内版留空即继承全局默认，
// 所以“不分版本”只是“两列都留空”的一个特例，不必再另存一套开关。
const LIMIT_FIELDS = [
  {key:'reserve_credits',         id:'Reserve',         label:'保留积分'},
  {key:'daily_token_limit',       id:'DailyToken',      label:'每日 Token 限额'},
  {key:'daily_credit_limit',      id:'DailyCredit',     label:'每日积分限额'},
  {key:'model_daily_token_limit', id:'ModelDailyToken', label:'按模型每日 Token 限额'},
  {key:'expiring_window_days',    id:'ExpiringWindow',  label:'临期积分优先'},
];
const LIMIT_SCOPES = [
  {scope:'global', prefix:'Global', label:'全局默认'},
  {scope:'intl',   prefix:'Intl',   label:'国际版'},
  {scope:'cn',     prefix:'Cn',     label:'国内版'},
];

function limitEl(prefix, id){
  return document.getElementById('limit' + prefix + id);
}

function limitHasOverride(entry){
  return LIMIT_SCOPES.slice(1).some(
    ({scope}) => entry[scope] !== null && entry[scope] !== undefined);
}

// 括号里写清这条护栏当前生效的值：先全局，再任何被单独设置的版本。
function limitBadge(entry){
  const bits = [];
  const globalValue = Number(entry.global || 0);
  if(globalValue > 0) bits.push('全局 ' + fmt(globalValue));
  for(const {scope, label} of LIMIT_SCOPES.slice(1)){
    const value = entry[scope];
    if(value !== null && value !== undefined) bits.push(label + ' ' + fmt(value));
  }
  return bits.length ? ('(' + bits.join(' · ') + ')') : '(全部关闭)';
}

function toggleLimitRealms(show){
  document.querySelectorAll('.limit-realm-col').forEach(el => {
    el.style.display = show ? '' : 'none';
  });
}

function applyLimits(data){
  const limits = data.limits || {};
  const anyOverride = LIMIT_FIELDS.some(
    field => limitHasOverride(limits[field.key] || {}));
  for(const field of LIMIT_FIELDS){
    const entry = limits[field.key] || {};
    const globalValue = Number(entry.global || 0);
    const globalInput = limitEl('Global', field.id);
    if(globalInput) globalInput.value = String(globalValue);
    for(const {scope, prefix} of LIMIT_SCOPES.slice(1)){
      const input = limitEl(prefix, field.id);
      const raw = entry[scope];
      const inherited = (raw === null || raw === undefined);
      if(input){
        input.value = inherited ? '' : String(raw);
        // 占位符直接写出继承到的那个数，省得再翻回全局列对照。
        input.placeholder = '继承 ' + fmt(globalValue);
      }
    }
    const state = document.getElementById('set' + field.id + 'State');
    if(state){
      state.textContent = limitBadge(entry);
      state.style.color = (globalValue > 0 || anyOverride) ? 'var(--accent2)' : 'var(--dim)';
    }
  }
  const expiringToggle = document.getElementById('setExpiringWindowToggle');
  if(expiringToggle){
    expiringToggle.checked =
      Number((limits.expiring_window_days || {}).global || 0) > 0;
  }
  const includeResetToggle = document.getElementById('setExpiringIncludeResetToggle');
  if(includeResetToggle){
    includeResetToggle.checked =
      Number((limits.expiring_include_cycle_reset || {}).global || 0) > 0;
  }
  const toggle = document.getElementById('setLimitsPerRealm');
  if(toggle) toggle.checked = anyOverride;
  toggleLimitRealms(anyOverride);
  const sectionState = document.getElementById('setLimitsState');
  if(sectionState){
    sectionState.textContent = anyOverride ? '(已分版本设置)' : '(全局生效)';
    sectionState.style.color = anyOverride ? 'var(--accent2)' : 'var(--dim)';
  }
}

function limitFormValue(prefix, field){
  const input = limitEl(prefix, field.id);
  return input ? String(input.value).trim() : '';
}

async function saveLimits(btn){
  const perRealmBox = document.getElementById('setLimitsPerRealm');
  const showRealms = !!(perRealmBox && perRealmBox.checked);
  const payload = {};
  for(const field of LIMIT_FIELDS){
    const globalValue = Math.floor(Number(limitFormValue('Global', field) || 0));
    if(!Number.isFinite(globalValue) || globalValue < 0){
      toast('「' + field.label + '」的全局默认请填 0 或正整数', 'warn'); return;
    }
    const entry = {global: globalValue};
    for(const {scope, prefix, label} of LIMIT_SCOPES.slice(1)){
      const raw = limitFormValue(prefix, field);
      // 收起分版本、或该版本留空，都表示“继承全局”；服务端收到 null 会清掉旧覆盖值。
      if(!showRealms || raw === ''){ entry[scope] = null; continue; }
      const value = Math.floor(Number(raw));
      if(!Number.isFinite(value) || value < 0){
        toast('「' + field.label + '」的' + label + '请填 0 或正整数（留空 = 继承全局）', 'warn'); return;
      }
      entry[scope] = value;
    }
    payload[field.key] = entry;
  }
  if(btn) btn.disabled = true;
  try {
    await postJSON('/settings/save', {limits: payload});
    toast('限额已保存', 'ok');
    loadSettings();
  } catch(e) {
    toast('保存失败: ' + e.message, 'bad');
  } finally {
    if(btn) btn.disabled = false;
  }
}

/* 临期积分优先的开关：开着等价于「窗口天数 > 0」，关掉就写 0。窗口天数本身
   仍可在表格里单独填（例如 3 天、14 天），开关只负责一键开/关。 */
async function toggleExpiringWindow(el){
  const enabled = !!(el && el.checked);
  const input = document.getElementById('limitGlobalExpiringWindow');
  const current = Math.floor(Number(input && input.value) || 0);
  const value = enabled ? (current > 0 ? current : 7) : 0;
  if(input) input.value = String(value);
  el.disabled = true;
  try {
    await postJSON('/settings/save', {limits:{expiring_window_days:{global:value}}});
    toast(enabled ? '已开启临期积分优先' : '已关闭临期积分优先', 'ok');
    loadSettings();
  } catch(e) {
    toast('保存失败: ' + e.message, 'bad');
    el.checked = !enabled;
  } finally {
    el.disabled = false;
  }
}

/* 按月重置包是否计入临期优先：默认关闭，避免免费套餐/体验版在每个月底都被
   当成「即将作废」而抢占流量。开启后，这类包的周期结束时间会参与同一套
   加权调度，适合「月初重置、想先把本月额度用掉」的部署。 */
async function toggleExpiringIncludeReset(el){
  const enabled = !!(el && el.checked);
  el.disabled = true;
  try {
    await postJSON('/settings/save', {
      limits:{expiring_include_cycle_reset:{global: enabled ? 1 : 0}},
    });
    toast(enabled
      ? '已开启：每月重置的包也计入临期优先'
      : '已关闭：每月重置的包不参与临期优先', 'ok');
    loadSettings();
  } catch(e) {
    toast('保存失败: ' + e.message, 'bad');
    el.checked = !enabled;
  } finally {
    el.disabled = false;
  }
}

/* 积分数据的后台刷新间隔。分派读的是账号上缓存的积分余额，只有签到/每日活跃
   会刷新它；这里给一个 TTL，超时的账号由后台每十分钟挑最旧的一个刷一次，填 0
   关闭后台刷新。 */
async function saveCreditsRefreshHours(btn){
  const input = document.getElementById('setCreditsRefreshHours');
  const value = Number(input && input.value);
  if(!Number.isFinite(value) || value < 0){
    toast('积分数据刷新间隔请填 0 或正整数（0 = 关闭后台刷新）', 'warn'); return;
  }
  if(btn) btn.disabled = true;
  try {
    await postJSON('/settings/save', {credits_refresh_hours: value});
    toast('已保存积分数据刷新间隔', 'ok');
    loadSettings();
  } catch(e) {
    toast('保存失败: ' + e.message, 'bad');
  } finally {
    if(btn) btn.disabled = false;
  }
}

/* 价估算总开关。关闭时整块功能从界面上撤掉（价格列、KPI 卡片、取价子控件、
   未定价清单），只留开关本身；后端同时停止取价与算价。历史数据不动。 */
function applyPricingEnabled(on){
  const enabled = on !== false;
  PRICING_ON = enabled;
  document.body.classList.toggle('pricing-off', !enabled);
  const state = document.getElementById('setPricingEnabledState');
  if(state){
    state.textContent = enabled ? '(已启用)' : '(已关闭)';
    state.style.color = enabled ? 'var(--accent2)' : 'var(--dim)';
  }
  const note = document.getElementById('pricingOffNote');
  if(note) note.style.display = enabled ? 'none' : '';
  // 关闭时除开关本身外，取价控件、当前生效策略与未定价清单一起隐藏。
  const details = document.getElementById('pricingDetails');
  if(details) details.style.display = enabled ? '' : 'none';
  const controls = document.getElementById('pricingControls');
  if(controls) controls.style.display = enabled ? 'flex' : 'none';
}

async function savePricingEnabled(btn){
  const el = document.getElementById('setPricingEnabled');
  const value = !!(el && el.checked);
  if(btn) btn.disabled = true;
  try {
    await postJSON('/settings/save', {pricing_enabled: value});
    toast(value ? '已启用 OpenRouter 价估算' : '已关闭 OpenRouter 价估算', 'ok');
    loadSettings();
    if(value) loadPricingStatus();
  } catch(e) {
    // 开关点一下即生效，保存失败就把它拨回原位，别让界面和后端各说各话。
    if(el) el.checked = !value;
    toast('保存失败: ' + e.message, 'bad');
  } finally {
    if(btn) btn.disabled = false;
  }
}

async function savePricingMinutes(btn){
  const el = document.getElementById('setPricingMinutes');
  const value = Number((el || {}).value || 0);
  if(!Number.isFinite(value) || value < 0){ toast('请填写 0 或正数（分钟）', 'warn'); return; }
  if(btn) btn.disabled = true;
  try {
    await postJSON('/settings/save', {pricing_refresh_minutes: value});
    toast(value > 0 ? ('已启用：每 ' + value + ' 分钟取一次价') : '已关闭自动取价（仍可手动取一次）', 'ok');
    loadSettings();
  } catch(e) {
    toast('保存失败: ' + e.message, 'bad');
  } finally {
    if(btn) btn.disabled = false;
  }
}

async function loadPricingStatus(){
  const meta = document.getElementById('setPricingMeta');
  const box = document.getElementById('setPricingCurrent');
  if(!meta) return;
  try {
    const st = await getJSON('/pricing');
    const bits = [];
    if(st.current_at_label) bits.push('当前生效 ' + st.current_at_label + ' 那一份（' + (st.models || 0) + ' 个模型）');
    else bits.push('还没取过价，暂用出厂快照');
    if(st.last_run_label) bits.push('上次取价 ' + st.last_run_label);
    if(st.enabled && st.next_run_label) bits.push('下次 ' + st.next_run_label);
    bits.push('策略表 ' + (st.policies || 0) + ' 条');
    if(st.last_error) bits.push('上次失败：' + st.last_error);
    meta.textContent = '　' + bits.join('；');
    meta.style.color = st.last_error ? 'var(--warn)' : 'var(--dim)';
    if(box){
      const cur = st.current || {};
      const models = Object.keys(cur);
      box.innerHTML = models.length
        ? '<details><summary style="cursor:pointer">展开查看每个模型当前生效的策略</summary>'
          + '<div style="margin-top:6px;max-height:260px;overflow:auto;font-family:monospace;line-height:1.7">'
          + models.map(m => esc(m) + ' → ' + esc(cur[m].id || '')
              + (cur[m].via === 'variant' ? '（继承自 ' + esc(cur[m].inherited_from || '?') + '）' : '')
              + (cur[m].label ? '　' + esc(cur[m].label) + ' 首次取到' : '')).join('<br>')
          + '</div></details>'
        : '';
    }
    renderPricingGaps(st);
  } catch(e) {
    meta.textContent = '';
    if(box) box.innerHTML = '';
  }
}

/* ---- unpriced models: what shows a dash, why, and a way to map it ---- */
const PRICING_GAP_LABELS = {
  or_missing: {text: 'OpenRouter 无对应', color: 'var(--warn)'},
  variant_unmatched: {text: '变体名未命中基准', color: 'var(--warn)'},
  alias: {text: '虚拟别名（非实体模型）', color: 'var(--dim)'},
};

function safeModelId(value){
  // Model ids and OpenRouter ids are [A-Za-z0-9._/:-]; anything else is
  // dropped before it reaches an attribute or an inline handler argument.
  return String(value == null ? '' : value).replace(/[^A-Za-z0-9._/:\-]/g, '');
}

function renderPricingGaps(st){
  const box = document.getElementById('setPricingGaps');
  if(!box) return;
  const gaps = Array.isArray(st.gaps) ? st.gaps : [];
  const sum = st.gap_summary || {};
  const head = '<div style="font-size:12px;color:var(--dim);margin-top:10px">'
    + '<b>未定价模型</b>：' + fmt(sum.total || 0) + ' 个需要人工关注'
    + (sum.or_missing ? '（无对应 ' + fmt(sum.or_missing) + '）' : '')
    + (sum.variant_unmatched ? '（变体未命中 ' + fmt(sum.variant_unmatched) + '）' : '')
    + (sum.aliases ? '；另有 ' + fmt(sum.aliases) + ' 个虚拟别名不参与统计' : '')
    + (sum.variants_enabled === false ? '；变体继承当前已关闭' : '')
    + '</div>';
  if(!gaps.length){
    box.innerHTML = head + '<div style="font-size:12px;color:var(--accent2);margin-top:4px">全部模型都有价。</div>';
    return;
  }
  const rows = gaps.map(g => {
    const model = safeModelId(g.model);
    const label = PRICING_GAP_LABELS[g.reason] || {text: g.reason || '未定价', color: 'var(--dim)'};
    const cands = (g.candidates || []).map(c =>
      '<a href="javascript:void(0)" data-or-id="' + safeModelId(c)
      + '" onclick="fillPricingMapping(this)" style="color:var(--accent2)">' + esc(c) + '</a>'
    ).join('、');
    const editable = g.reason !== 'alias';
    const control = editable
      ? '<input placeholder="vendor/model" style="width:190px;background:var(--panel2);'
        + 'border:1px solid var(--line);border-radius:6px;padding:4px 8px;color:var(--fg);font:inherit;font-size:12px">'
        + '<button onclick="savePricingMapping(this)" style="font-size:12px;padding:4px 10px">登记</button>'
      : '<span style="color:var(--dim);font-size:12px">无需登记</span>';
    return '<div data-model="' + model + '" style="display:flex;align-items:center;gap:8px;'
      + 'flex-wrap:wrap;padding:5px 0;border-top:1px solid var(--line)">'
      + '<span class="mono" style="font-size:12px;min-width:180px">' + esc(g.model) + '</span>'
      + '<span style="font-size:12px;color:' + label.color + '">' + esc(label.text) + '</span>'
      + '<span style="font-size:12px;color:var(--dim)">' + (cands ? '候选：' + cands : '') + '</span>'
      + control + '</div>';
  }).join('');
  box.innerHTML = head
    + '<details style="margin-top:4px"><summary style="cursor:pointer;font-size:12px">展开逐条查看 / 手填 OpenRouter id</summary>'
    + '<div style="margin-top:4px;max-height:320px;overflow:auto">' + rows + '</div>'
    + '<div style="font-size:11px;color:var(--dim);margin-top:6px">手填的映射存在数据目录的 pricing-overrides.json（不改源码），登记后立即触发一次取价；留空提交即删除该映射。候选只是字面相似度建议，不自动采用。</div>'
    + '</details>';
}

function fillPricingMapping(link){
  const row = link.closest('[data-model]');
  const input = row && row.querySelector('input');
  if(input) input.value = link.getAttribute('data-or-id') || '';
}

async function savePricingMapping(btn){
  const row = btn.closest('[data-model]');
  if(!row) return;
  const model = row.getAttribute('data-model');
  const input = row.querySelector('input');
  const orId = (input && input.value || '').trim();
  btn.disabled = true;
  try {
    const res = await postJSON('/pricing/mapping', {model: model, or_id: orId});
    toast(res.msg || '已记录', res.known || !orId ? 'ok' : 'warn');
    setTimeout(loadPricingStatus, 3000);
    setTimeout(loadPricingStatus, 12000);
  } catch(e) {
    toast('登记失败: ' + e.message, 'bad');
  } finally {
    btn.disabled = false;
  }
}

async function savePricingVariant(btn){
  const el = document.getElementById('setPricingVariant');
  const value = !!(el && el.checked);
  if(btn) btn.disabled = true;
  try {
    const res = await postJSON('/settings/save', {pricing_variant_inherit: value});
    toast(value
      ? '已开启：带渠道后缀的模型按基准模型继承定价（仅在唯一命中时）'
      : '已关闭变体继承：带后缀的名字不再自动取价', 'ok');
    if(res.pricing_refresh_started) setTimeout(loadPricingStatus, 4000);
    loadSettings();
  } catch(e) {
    toast('保存失败: ' + e.message, 'bad');
  } finally {
    if(btn) btn.disabled = false;
  }
}

async function refreshPricingNow(btn){
  if(btn) btn.disabled = true;
  try {
    const st = await postJSON('/pricing/refresh', {});
    toast(st.msg || '已开始抓取', 'ok');
    // The fetch runs on the server's own thread, so come back for the result
    // instead of holding the button.
    setTimeout(loadPricingStatus, 4000);
    setTimeout(loadPricingStatus, 15000);
  } catch(e) {
    toast('触发失败: ' + e.message, 'bad');
  } finally {
    if(btn) btn.disabled = false;
  }
}

async function saveAnthropicMessages(btn){
  const el = document.getElementById('setAnthropicMessages');
  const value = !!(el && el.checked);
  if(btn) btn.disabled = true;
  try {
    await postJSON('/settings/save', {enable_anthropic_messages: value});
    toast(value ? '已启用：Anthropic Messages 接口' : '已关闭：Anthropic Messages 接口', 'ok');
    loadSettings();
  } catch(e) {
    toast('保存失败: ' + e.message, 'bad');
  } finally {
    if(btn) btn.disabled = false;
  }
}

async function saveModelAliasesEnabled(btn){
  const el = document.getElementById('setModelAliasesEnabled');
  const value = !!(el && el.checked);
  if(btn) btn.disabled = true;
  try {
    await postJSON('/settings/save', {model_aliases_enabled: value});
    toast(value ? '已启用：模型别名（别名与原名都可调用）' : '已关闭：模型别名（只按原名调用）', 'ok');
    loadSettings();
  } catch(e) {
    if(el) el.checked = !value;
    toast('保存失败: ' + e.message, 'bad');
  } finally {
    if(btn) btn.disabled = false;
  }
}

async function saveReasoningEffortMap(btn){
  const el = document.getElementById('setReasoningEffortMap');
  const value = !!(el && el.checked);
  if(btn) btn.disabled = true;
  try {
    await postJSON('/settings/save', {reasoning_effort_map: value});
    toast(value ? '已启用：思考等级挡位映射' : '已关闭：思考等级原样透传', 'ok');
    loadSettings();
  } catch(e) {
    toast('保存失败: ' + e.message, 'bad');
  } finally {
    if(btn) btn.disabled = false;
  }
}

async function saveModelsOnlyAvailable(btn){
  const el = document.getElementById('setModelsOnlyAvailable');
  const value = !!(el && el.checked);
  if(btn) btn.disabled = true;
  try {
    await postJSON('/settings/save', {models_only_available: value});
    toast(value ? '已启用：/models 只列出可用模型' : '已关闭：/models 返回全量目录', 'ok');
    loadSettings();
  } catch(e) {
    toast('保存失败: ' + e.message, 'bad');
  } finally {
    if(btn) btn.disabled = false;
  }
}

async function saveFilterModelsByKey(btn){
  const el = document.getElementById('setFilterModelsByKey');
  const value = !!(el && el.checked);
  if(btn) btn.disabled = true;
  try {
    await postJSON('/settings/save', {filter_models_by_key: value});
    toast(value ? '已启用 /models 的 API Key 过滤' : '已关闭 /models 的 API Key 过滤', 'ok');
    loadSettings();
  } catch(e) {
    toast('保存失败: ' + e.message, 'bad');
  } finally {
    if(btn) btn.disabled = false;
  }
}



async function saveAutoSwitchProduct(btn){
  const el = document.getElementById('setAutoSwitch');
  const value = !!(el && el.checked);
  const products = [];
  [['setAutoSwitchWB', 'workbuddy'], ['setAutoSwitchVSC', 'vscode'],
   ['setAutoSwitchCLI', 'cli']].forEach(function(pair){
    const input = document.getElementById(pair[0]);
    if(input && input.checked) products.push(pair[1]);
  });
  if(!products.length){
    toast('至少选择一个身份', 'bad');
    return;
  }
  if(btn) btn.disabled = true;
  try {
    await postJSON('/settings/save', {auto_switch_product: value,
                                      auto_switch_products: products});
    toast(value ? '已启用：429 时自动切换出站身份' : '已关闭自动切换出站身份', 'ok');
    loadSettings();
  } catch(e) {
    toast('保存失败: ' + e.message, 'bad');
  } finally {
    if(btn) btn.disabled = false;
  }
}

let IDENTITY_VERSION_DEFAULTS = {};
let IDENTITY_VERSION_CURRENT = {};
const IDENTITY_VERSION_FIELDS = [
  ['desktop_intl', 'WorkBuddy 国际版', 'setIdentityVerDesktopIntl'],
  ['desktop_cn', 'WorkBuddy 国内版', 'setIdentityVerDesktopCn'],
  ['desktop_cli', '桌面端内置 CLI', 'setIdentityVerDesktopCli'],
  ['vscode_product', 'VSCode 扩展', 'setIdentityVerVscodeProduct'],
  ['vscode_ide', '宿主 VSCode', 'setIdentityVerVscodeIde'],
  ['cli', 'CodeBuddy CLI', 'setIdentityVerCli'],
  ['sdk', 'OpenAI Node SDK', 'setIdentityVerSdk'],
  ['node', 'Node 版本', 'setIdentityVerNode'],
];
function renderIdentityVersions(){
  const summary = document.getElementById('identityVersionSummary');
  if(summary){
    summary.innerHTML = IDENTITY_VERSION_FIELDS.map(function(item){
      const key = item[0], label = item[1];
      const defaultValue = IDENTITY_VERSION_DEFAULTS[key] || '-';
      const cnDefault = key === 'desktop_cli' && IDENTITY_VERSION_DEFAULTS.desktop_cli_cn;
      const fallback = cnDefault ? 'CN ' + cnDefault + ' / INTL ' + defaultValue : defaultValue;
      const override = IDENTITY_VERSION_CURRENT[key];
      const current = override || fallback;
      const changed = override && (override !== defaultValue || (cnDefault && override !== cnDefault));
      return '<div>' + esc(label) + '：<span class="mono" style="color:var(--fg)">'
        + esc(current) + '</span> '
        + (changed
            ? '<span class="badge warn" style="font-size:10px">已修改（默认 ' + esc(fallback) + '）</span>'
            : '<span style="color:var(--dim-light)">默认</span>')
        + '</div>';
    }).join('');
  }
  IDENTITY_VERSION_FIELDS.forEach(function(item){
    const el = document.getElementById(item[2]);
    if(el) el.value = IDENTITY_VERSION_CURRENT[item[0]] || '';
  });
}
function toggleIdentityVersionEditor(open){
  const el = document.getElementById('identityVersionEditor');
  if(!el) return;
  const show = open === undefined ? el.style.display === 'none' : open;
  el.style.display = show ? 'block' : 'none';
  const password = document.getElementById('setIdentityVersionPassword');
  if(password){
    password.disabled = !show;
    if(!show) password.value = '';
  }
}
async function saveIdentityVersions(btn){
  const passwordEl = document.getElementById('setIdentityVersionPassword');
  const password = String((passwordEl && passwordEl.value) || '');
  if(!password){ toast('请输入面板密码', 'warn'); return; }
  const versions = {};
  IDENTITY_VERSION_FIELDS.forEach(function(item){
    const el = document.getElementById(item[2]);
    const value = String((el && el.value) || '').trim();
    if(value) versions[item[0]] = value;
  });
  if(btn) btn.disabled = true;
  try {
    await postJSON('/settings/save', {identity_versions: versions, panel_password: password});
    toast('出站身份版本号已保存', 'ok');
    toggleIdentityVersionEditor(false);
    loadSettings();
  } catch(e) {
    toast('保存失败: ' + e.message, 'bad');
  } finally {
    if(btn) btn.disabled = false;
  }
}

async function savePrivateData(btn){
  const el = document.getElementById('setPrivateData');
  const value = el ? el.value : 'auto';
  if(['auto', 'true', 'false'].indexOf(value) < 0) return;
  if(btn) btn.disabled = true;
  try {
    await postJSON('/settings/save', {identity: {private_data: value}});
    toast('已保存数据用途声明: ' + value, 'ok');
    loadSettings();
  } catch(e) {
    toast('保存失败: ' + e.message, 'bad');
  } finally {
    if(btn) btn.disabled = false;
  }
}

/* 随机提示词开关。后端只接受严格布尔，所以这里直接发勾选状态；存失败时把开关
   拨回去，免得界面显示一个其实没落盘的状态。 */
async function saveDailyChatRandomPrompt(){
  const el = document.getElementById('setDailyChatRandomPrompt');
  const value = !!(el && el.checked);
  try {
    await postJSON('/settings/save', {daily_chat_web_random_prompt: value});
    toast(value ? '已启用：网页活跃随机提示词'
                : '已关闭：网页活跃固定发 Hi', 'ok');
    loadSettings();
  } catch(e) {
    toast('保存失败: ' + e.message, 'bad');
    if(el) el.checked = !value;
  }
}

let PROMPT_PICKER_BUILTIN = [];
let PROMPT_PICKER_SELECTED = new Set();
let PROMPT_PICKER_CUSTOM = new Set();

function promptPickerItems(){
  const out = [];
  const seen = new Set();
  PROMPT_PICKER_BUILTIN.concat(Array.from(PROMPT_PICKER_CUSTOM)).forEach(function(p){
    if(p && !seen.has(p)){ seen.add(p); out.push(p); }
  });
  return out;
}
function updatePromptPickerState(){
  const el = document.getElementById('setDailyChatPromptsState');
  if(!el) return;
  el.textContent = PROMPT_PICKER_SELECTED.size
    ? ('已选 ' + PROMPT_PICKER_SELECTED.size + ' 条')
    : '默认全部内置 300 条';
}
function renderPromptPicker(){
  const list = document.getElementById('promptPickerList');
  if(!list) return;
  const items = promptPickerItems();
  list.innerHTML = items.map(function(p){
    const checked = PROMPT_PICKER_SELECTED.has(p) ? ' checked' : '';
    return '<label class="prompt-pick-row" data-search="' + esc(p.toLowerCase()) + '" style="display:flex;align-items:flex-start;gap:8px;padding:4px 2px;font-size:13px;cursor:pointer"><input type="checkbox" value="' + esc(p) + '"' + checked + ' onchange="togglePromptPicker(this)"><span>' + esc(p) + '</span></label>';
  }).join('') || '<div style="font-size:12px;color:var(--dim);padding:4px">没有提示词</div>';
  updatePromptPickerState();
}
function openPromptPicker(){
  const stored = Array.isArray(window.DAILY_CHAT_PROMPTS_STORED)
    ? window.DAILY_CHAT_PROMPTS_STORED : [];
  PROMPT_PICKER_CUSTOM = new Set(stored.filter(function(p){
    return PROMPT_PICKER_BUILTIN.indexOf(p) < 0;
  }));
  PROMPT_PICKER_SELECTED = new Set(stored.length ? stored : PROMPT_PICKER_BUILTIN);
  renderPromptPicker();
  const mask = document.getElementById('promptPickerMask');
  if(mask) mask.style.display = 'flex';
  const search = document.getElementById('promptPickerSearch');
  if(search) search.value = '';
}
function closePromptPicker(){
  const mask = document.getElementById('promptPickerMask');
  if(mask) mask.style.display = 'none';
}
function togglePromptPicker(el){
  if(el.checked) PROMPT_PICKER_SELECTED.add(el.value);
  else PROMPT_PICKER_SELECTED.delete(el.value);
  updatePromptPickerState();
}
function setPromptPickerAll(on){
  const list = document.getElementById('promptPickerList');
  if(!list) return;
  list.querySelectorAll('input[type=checkbox]').forEach(function(el){
    el.checked = on;
    if(on) PROMPT_PICKER_SELECTED.add(el.value);
    else PROMPT_PICKER_SELECTED.delete(el.value);
  });
  updatePromptPickerState();
}
function filterPromptPicker(){
  const input = document.getElementById('promptPickerSearch');
  const list = document.getElementById('promptPickerList');
  if(!list) return;
  const q = String((input && input.value) || '').trim().toLowerCase();
  list.querySelectorAll('.prompt-pick-row').forEach(function(el){
    el.style.display = !q || (el.getAttribute('data-search') || '').indexOf(q) >= 0 ? 'flex' : 'none';
  });
}
function addPromptPickerCustom(){
  const ta = document.getElementById('promptPickerCustom');
  const lines = String((ta && ta.value) || '').split('\n')
    .map(function(s){ return s.trim(); }).filter(function(s){ return s.length > 0; });
  lines.forEach(function(p){
    PROMPT_PICKER_CUSTOM.add(p);
    PROMPT_PICKER_SELECTED.add(p);
  });
  if(ta) ta.value = '';
  renderPromptPicker();
}
async function savePromptPicker(btn){
  const prompts = Array.from(PROMPT_PICKER_SELECTED);
  if(btn) btn.disabled = true;
  try {
    const res = await postJSON('/settings/save', {daily_chat_web_prompts: prompts});
    const stored = Array.isArray(res && res.daily_chat_web_prompts)
      ? res.daily_chat_web_prompts : prompts;
    window.DAILY_CHAT_PROMPTS_STORED = stored;
    toast(stored.length ? ('已保存 ' + stored.length + ' 条候选提示词')
                        : '已清空：使用全部内置 300 条', 'ok');
    closePromptPicker();
    loadSettings();
  } catch(e) {
    toast('保存失败: ' + e.message, 'bad');
  } finally {
    if(btn) btn.disabled = false;
  }
}

// ---- 国际版每日活跃：候选模型序列 + 预算 -------------------------------------
// 旧的六个旋钮（最多尝试次数 / 失败重试 / 回退开关 / 回退组合 / 首轮等待 /
// 建会话退避）在代码里互相覆盖，面板上又看不出来，所以整块换成一个有序候选序列
// 加一个总预算：顺序即优先级，预算用完必给结论。
let DAILY_CHAT_MODEL_SELECTED = [];   // 面板上正在编辑的有序候选
let DAILY_CHAT_MODELS = null;         // /models 的元数据缓存

async function loadDailyChatModels(){
  if(DAILY_CHAT_MODELS) return DAILY_CHAT_MODELS;
  try {
    const r = await getJSON('/panel/model-catalog?realm=intl');
    const out = [];
    for(const m of (r.data || [])){
      if(!m.id) continue;
      const credits = String(m.credits == null ? '' : m.credits).trim();
      const raw = credits.toLowerCase().replace(/^x/, '');
      const free = (raw === '0.00' || raw === '0');
      out.push({id: m.id, free: free, credits: credits});
    }
    // 免费的在前，其余在后，各自按 id 排序。
    out.sort((a, b) => (a.free === b.free ? a.id.localeCompare(b.id) : (a.free ? -1 : 1)));
    DAILY_CHAT_MODELS = out;
  } catch(e) {
    DAILY_CHAT_MODELS = [];
  }
  return DAILY_CHAT_MODELS;
}

async function renderDailyChatModelList(selected){
  DAILY_CHAT_MODEL_SELECTED = Array.isArray(selected) ? selected.slice() : [];
  const state = document.getElementById('setDailyChatModelsState');
  if(state){
    state.textContent = DAILY_CHAT_MODEL_SELECTED.length
      ? ('已指定 ' + DAILY_CHAT_MODEL_SELECTED.length + ' 个 · 按顺序试')
      : '(自动：首选 + 该区域免费模型)';
    state.style.color = DAILY_CHAT_MODEL_SELECTED.length ? 'var(--accent2)' : 'var(--dim)';
  }
  const box = document.getElementById('setDailyChatModelList');
  if(!box) return;
  if(!DAILY_CHAT_MODEL_SELECTED.length){
    box.innerHTML = '<div style="font-size:12px;color:var(--dim)">自动模式：按“优先 DeepSeek Flash”开关决定是否先试 Flash，失败后按当前渠道目录顺序切换免费模型。</div>';
    return;
  }
  const models = await loadDailyChatModels();
  const byId = {};
  for(const m of models) byId[m.id] = m;
  box.innerHTML = DAILY_CHAT_MODEL_SELECTED.map(function(id, index){
    const meta = byId[id];
    const tag = meta ? (meta.free ? '免费' : (meta.credits || '付费')) : '不在目录里';
    return '<div style="display:flex;align-items:center;gap:8px;font-size:12px">'
      + '<span style="color:var(--dim);min-width:18px">' + (index + 1) + '.</span>'
      + '<span style="font-family:var(--mono,monospace)">' + esc(id) + '</span>'
      + '<span style="color:var(--dim-light)">' + esc(tag) + '</span>'
      + '<button class="sec mini" onclick="moveDailyChatModel(' + index + ',-1)">↑</button>'
      + '<button class="sec mini" onclick="moveDailyChatModel(' + index + ',1)">↓</button>'
      + '<button class="sec mini" onclick="removeDailyChatModel(' + index + ')">×</button>'
      + '</div>';
  }).join('');
}

function moveDailyChatModel(index, delta){
  const next = index + delta;
  if(index < 0 || index >= DAILY_CHAT_MODEL_SELECTED.length) return;
  if(next < 0 || next >= DAILY_CHAT_MODEL_SELECTED.length) return;
  const list = DAILY_CHAT_MODEL_SELECTED.slice();
  const item = list.splice(index, 1)[0];
  list.splice(next, 0, item);
  renderDailyChatModelList(list);
}
function removeDailyChatModel(index){
  const list = DAILY_CHAT_MODEL_SELECTED.slice();
  if(index < 0 || index >= list.length) return;
  list.splice(index, 1);
  renderDailyChatModelList(list);
}
async function toggleDailyChatModelPicker(){
  const el = document.getElementById('setDailyChatModelPicker');
  if(!el) return;
  const opening = el.style.display === 'none';
  el.style.display = opening ? 'block' : 'none';
  if(opening) await renderDailyChatModelPicker();
}
async function renderDailyChatModelPicker(){
  const list = document.getElementById('setDailyChatModelPickList');
  if(!list) return;
  const models = await loadDailyChatModels();
  list.innerHTML = (models || []).map(function(m){
    const checked = DAILY_CHAT_MODEL_SELECTED.indexOf(m.id) >= 0 ? ' checked' : '';
    const tag = m.free ? '免费' : (m.credits || '付费');
    return '<label class="fallback-pick-row" data-search="' + esc(m.id.toLowerCase()) + '" style="display:flex;align-items:center;gap:6px;font-size:12px;padding:3px 4px"><input type="checkbox" value="' + esc(m.id) + '"' + checked + ' onchange="toggleDailyChatModel(this)">' + esc(m.id) + ' <span style="color:var(--dim-light)">' + esc(tag) + '</span></label>';
  }).join('') || '<div style="font-size:12px;color:var(--dim);padding:4px">模型清单为空</div>';
}
function toggleDailyChatModel(el){
  const id = el.value;
  const list = DAILY_CHAT_MODEL_SELECTED.slice();
  const index = list.indexOf(id);
  if(el.checked && index < 0) list.push(id);
  if(!el.checked && index >= 0) list.splice(index, 1);
  renderDailyChatModelList(list);
}
function setDailyChatModelAll(on){
  const box = document.getElementById('setDailyChatModelPickList');
  if(!box) return;
  const ids = Array.from(box.querySelectorAll('input[type=checkbox]')).map(function(el){ return el.value; });
  if(!on){ renderDailyChatModelList([]); renderDailyChatModelPicker(); return; }
  const merged = DAILY_CHAT_MODEL_SELECTED.slice();
  for(const id of ids) if(merged.indexOf(id) < 0) merged.push(id);
  renderDailyChatModelList(merged);
  renderDailyChatModelPicker();
}
function filterDailyChatModelPicker(){
  const input = document.getElementById('setDailyChatModelSearch');
  const box = document.getElementById('setDailyChatModelPickList');
  if(!box) return;
  const q = String((input && input.value) || '').trim().toLowerCase();
  box.querySelectorAll('.fallback-pick-row').forEach(function(el){
    el.style.display = !q || (el.getAttribute('data-search') || '').indexOf(q) >= 0 ? 'flex' : 'none';
  });
}
async function resetDailyChatModels(){
  renderDailyChatModelList([]);
  await renderDailyChatModelPicker();
}
function resetDailyChatTimes(){
  renderDailyChatTimes([]);
}

async function saveDailyChatModule(btn){
  const activityEl = document.getElementById('setDailyActivity');
  const webEl = document.getElementById('setDailyChatWeb');
  const budgetEl = document.getElementById('setDailyChatBudget');
  const turnEl = document.getElementById('setDailyChatTurnTimeout');
  const concEl = document.getElementById('setDailyChatWebConcurrency');
  const backoffEl = document.getElementById('setDailyChatWebRetryBackoff');
  const catchupEl = document.getElementById('setDailyChatStartupCatchup');
  const fallbackEl = document.getElementById('setDailyChatActivityFallback');
  const payload = {
    daily_chat_web: !!(webEl && webEl.checked),
    daily_chat_models: DAILY_CHAT_MODEL_SELECTED.slice(),
    daily_chat_budget: Number((budgetEl && budgetEl.value) || 0),
    daily_chat_web_timeout: Number((turnEl && turnEl.value) || 120),
    daily_chat_web_concurrency: Number((concEl && concEl.value) || 1),
    daily_chat_web_retry_backoff: Number((backoffEl && backoffEl.value) || 0),
    daily_chat_startup_catchup: !!(catchupEl && catchupEl.checked),
    daily_chat_web_fallback_activity: !!(fallbackEl && fallbackEl.checked),
    schedule: {daily_chat: DAILY_CHAT_TIMES_SELECTED.slice()}
  };
  // 总开关只在勾选框已按 /settings 回填过时才提交：设置没读到（或页面上没有
  // 这个元素）时不能凭默认状态把它悄悄写成关闭——缺省是开，不提交就保持原值。
  if(activityEl && activityEl.dataset && activityEl.dataset.loaded === '1'){
    payload.daily_activity = !!activityEl.checked;
  }
  if(btn) btn.disabled = true;
  const state = document.getElementById('setDailyChatSaveState');
  try {
    await postJSON('/settings/save', payload);
    if(state){ state.textContent = '已保存'; state.style.color = 'var(--accent2)'; }
    toast('每日活跃设置已保存', 'ok');
    loadSettings();
  } catch(e) {
    if(state){ state.textContent = ''; }
    toast('保存失败: ' + e.message, 'bad');
  } finally {
    if(btn) btn.disabled = false;
  }
}

async function resetDailyChatModule(btn){
  const budgetEl = document.getElementById('setDailyChatBudget');
  const turnEl = document.getElementById('setDailyChatTurnTimeout');
  const concEl = document.getElementById('setDailyChatWebConcurrency');
  const backoffEl = document.getElementById('setDailyChatWebRetryBackoff');
  const catchupEl = document.getElementById('setDailyChatStartupCatchup');
  const fallbackEl = document.getElementById('setDailyChatActivityFallback');
  if(budgetEl) budgetEl.value = '600';
  if(turnEl) turnEl.value = '120';
  if(concEl) concEl.value = '1';
  if(backoffEl) backoffEl.value = '5';
  if(catchupEl) catchupEl.checked = true;
  if(fallbackEl) fallbackEl.checked = false;
  renderDailyChatModelList([]);
  renderDailyChatTimes([]);
  if(btn) btn.disabled = true;
  try {
    await postJSON('/settings/save', {
      daily_chat_models: [],
      daily_chat_budget: 600,
      daily_chat_web_timeout: 120,
      daily_chat_web_concurrency: 1,
      daily_chat_web_retry_backoff: 5,
      daily_chat_startup_catchup: true,
      daily_chat_web_fallback_activity: false,
      schedule: {daily_chat: []}
    });
    toast('已恢复推荐值：随机两个时段、自动候选、预算 600 秒', 'ok');
    loadSettings();
  } catch(e) {
    toast('恢复失败: ' + e.message, 'bad');
  } finally {
    if(btn) btn.disabled = false;
  }
}

async function saveGlobalPrompt(btn){
  const modeEl = document.getElementById('setGlobalPromptMode');
  const textEl = document.getElementById('setGlobalPromptText');
  const mode = (modeEl && modeEl.value) || 'passthrough';
  const text = (textEl && textEl.value) || '';
  if(btn) btn.disabled = true;
  try {
    await postJSON('/settings/save', {prompt: {mode: mode, text: text}});
    toast(mode === 'passthrough' ? '已保存：全局提示词透传'
        : ('已保存：全局提示词' + (mode === 'append' ? '追加到 system' : '替换 system')), 'ok');
    loadSettings();
  } catch(e) {
    toast('保存失败: ' + e.message, 'bad');
  } finally {
    if(btn) btn.disabled = false;
  }
}

function renderBuddyCheckinSchedule(config){
  const formButton = document.getElementById('btnSaveBuddyCheckinSchedule');
  if(!config || !formButton) return;
  document.getElementById('buddyCheckinTimes').value = config.times.join(', ');
  document.getElementById('buddyCheckinMin').value = config.min_seconds;
  document.getElementById('buddyCheckinMax').value = config.max_seconds;
  document.getElementById('buddyCheckinEffective').textContent = config.effective_times.join(' / ');
  formButton.disabled = false;
}

async function saveBuddyCheckinSchedule(event){
  event.preventDefault();
  const button = document.getElementById('btnSaveBuddyCheckinSchedule');
  const config = {times: document.getElementById('buddyCheckinTimes').value,
    min_seconds: document.getElementById('buddyCheckinMin').valueAsNumber,
    max_seconds: document.getElementById('buddyCheckinMax').valueAsNumber};
  button.disabled = true;
  try{
    const data = await postJSON('/settings/save', {schedule: {buddy_checkin: config}});
    renderBuddyCheckinSchedule(data.schedule.buddy_checkin);
    toast('加油站签到排程已保存', 'ok');
  }catch(error){
    toast('保存失败: ' + error.message, 'bad');
  }finally{
    button.disabled = false;
  }
}

let DAILY_CHAT_TIMES_SELECTED = [];
function renderDailyChatTimes(times){
  DAILY_CHAT_TIMES_SELECTED = Array.isArray(times) ? times.slice().sort() : [];
  const list = document.getElementById('setDailyChatTimesList');
  if(list){
    list.innerHTML = DAILY_CHAT_TIMES_SELECTED.map(function(t){
      return '<span class="badge s" style="font-size:12px;padding:4px 8px;display:inline-flex;align-items:center;gap:6px">' + esc(t) + '<button class="key-action-btn" style="padding:0 4px" data-time="' + esc(t) + '" onclick="removeDailyChatTime(this)">×</button></span>';
    }).join('') || '<span style="font-size:12px;color:var(--dim)">未设置：每天随机两个时间（间隔 12 小时）</span>';
  }
  const state = document.getElementById('setDailyChatTimesState');
  if(state){
    state.textContent = DAILY_CHAT_TIMES_SELECTED.length
      ? ('独立时段 · ' + DAILY_CHAT_TIMES_SELECTED.join(' / '))
      : '每天随机两个时间（间隔 12 小时）';
    state.style.color = DAILY_CHAT_TIMES_SELECTED.length
      ? 'var(--accent2)' : 'var(--dim)';
  }
}
function addDailyChatTime(){
  const input = document.getElementById('setDailyChatTimeInput');
  const value = String((input && input.value) || '').trim();
  if(!value){ toast('请先选择时间', 'warn'); return; }
  if(DAILY_CHAT_TIMES_SELECTED.indexOf(value) < 0){
    DAILY_CHAT_TIMES_SELECTED.push(value);
    DAILY_CHAT_TIMES_SELECTED.sort();
  }
  renderDailyChatTimes(DAILY_CHAT_TIMES_SELECTED);
  if(input) input.value = '';
}
function removeDailyChatTime(el){
  const value = (el && el.getAttribute) ? el.getAttribute('data-time') : '';
  DAILY_CHAT_TIMES_SELECTED = DAILY_CHAT_TIMES_SELECTED.filter(function(t){ return t !== value; });
  renderDailyChatTimes(DAILY_CHAT_TIMES_SELECTED);
}
async function saveDailyChatTimes(btn){
  const times = DAILY_CHAT_TIMES_SELECTED.slice();
  if(btn) btn.disabled = true;
  try {
    await postJSON('/settings/save', {schedule: {daily_chat: times}});
    toast(times.length ? ('已保存每日活跃时段：' + times.join(' / '))
                       : '已清空：每日活跃改为每天随机两个时间', 'ok');
    loadSettings();
  } catch(e) {
    toast('保存失败: ' + e.message, 'bad');
  } finally {
    if(btn) btn.disabled = false;
  }
}

async function saveLocalWebTools(btn){
  const el = document.getElementById('setLocalWebTools');
  const value = !!(el && el.checked);
  if(btn) btn.disabled = true;
  try {
    await postJSON('/settings/save', {local_web_tools: value});
    toast(value ? '已启用：由网关代跑 web_search / web_fetch' : '已关闭：工具声明原样透传', 'ok');
    loadSettings();
  } catch(e) {
    toast('保存失败: ' + e.message, 'bad');
  } finally {
    if(btn) btn.disabled = false;
  }
}

async function loadWebGatewayAccounts(selected){
  const box = document.getElementById('wbAccountList');
  if(!box) return;
  try {
    const data = await getJSON('/accounts?realm=all');
    const rows = (data && data.accounts) || [];
    box.innerHTML = '';
    if(!rows.length){ box.textContent = '尚无账号'; return; }
    const allow = Array.isArray(selected) ? selected : null;
    rows.forEach(function(a){
      const label = document.createElement('label');
      label.style.cssText = 'display:flex;align-items:center;gap:8px;font-size:12px';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.dataset.uid = a.uid || '';
      cb.checked = allow ? allow.indexOf(a.uid) >= 0 : true;
      cb.style.cssText = 'width:14px;height:14px';
      const realm = a.realm === 'cn' ? '国内' : '国际';
      const state = a.tokenExpired ? ' · token 过期' : (a.enabled ? '' : ' · 已停用');
      const text = document.createElement('span');
      text.textContent = (a.nickname || a.uid || '?') + ' · ' + realm + state;
      label.appendChild(cb);
      label.appendChild(text);
      box.appendChild(label);
    });
  } catch(e) {
    box.textContent = '账号加载失败: ' + e.message;
  }
}

function toggleAllWebAccounts(on){
  document.querySelectorAll('#wbAccountList input[type=checkbox]').forEach(function(cb){
    cb.checked = !!on;
  });
}

function selectedWebAccounts(){
  const boxes = Array.prototype.slice.call(
    document.querySelectorAll('#wbAccountList input[type=checkbox]'));
  if(!boxes.length) return null;
  const uids = boxes.filter(function(cb){ return cb.checked; })
                    .map(function(cb){ return cb.dataset.uid; })
                    .filter(Boolean);
  if(uids.length === boxes.length) return null;
  return uids;
}

async function saveWebGateway(){
  const on = id => { const el = document.getElementById(id); return !!(el && el.checked); };
  const val = id => { const el = document.getElementById(id); return el ? el.value : ''; };
  const prev = (window.__wbGateway && typeof window.__wbGateway === 'object') ? window.__wbGateway : {};
  const prevPick = (list, name) => (Array.isArray(list) ? list : []).filter(x => x && x.name === name)[0] || {};
  const pickedAccounts = selectedWebAccounts();
  const accountBoxes = document.querySelectorAll('#wbAccountList input[type=checkbox]');
  if(accountBoxes.length && Array.isArray(pickedAccounts) && pickedAccounts.length === 0){
    toast('指定账号至少选一个，或全部勾选表示不限', 'bad');
    return;
  }
  const payload = {
    enabled: on('setWebGateway'),
    web_search_mode: val('setWebSearchMode') || 'multi',
    inject_in_protocols: on('setInjectAnthropic') || on('setInjectResponses')
      || on('setInjectGemini'),
    inject_protocols: []
      .concat(on('setInjectAnthropic') ? ['anthropic'] : [])
      .concat(on('setInjectResponses') ? ['responses'] : [])
      .concat(on('setInjectGemini') ? ['gemini'] : []),
    search_providers: [
      Object.assign({}, prevPick(prev.search_providers, 'workbuddy'), {
        name: 'workbuddy', enabled: on('setSearchWorkbuddy'),
        priority: 10, fallback: true, realm: val('setWorkbuddyRealm') || 'all',
        allowed_uids: pickedAccounts
      }),
      Object.assign({}, prevPick(prev.search_providers, 'local-engines'), {
        name: 'local-engines', enabled: on('setSearchLocal'), priority: 20, fallback: true
      })
    ],
    fetch_providers: [
      Object.assign({}, prevPick(prev.fetch_providers, 'workbuddy'), {
        name: 'workbuddy', enabled: on('setFetchWorkbuddy'), priority: 10, fallback: true
      }),
      Object.assign({}, prevPick(prev.fetch_providers, 'local-http'), {
        name: 'local-http', enabled: on('setFetchLocal'), priority: 20, fallback: true
      })
    ]
  };
  try {
    await postJSON('/settings/save', {web_gateway: payload});
    toast('网页工具网关已保存', 'ok');
    loadSettings();
  } catch(e) {
    toast('保存失败: ' + e.message, 'bad');
  }
}

async function saveRemainingPriority(btn){
  const el = document.getElementById('setRemainingPriority');
  const value = !!(el && el.checked);
  if(btn) btn.disabled = true;
  try {
    await postJSON('/settings/save', {remaining_priority_enabled: value});
    toast(value ? '已启用：剩余用量接近耗尽的组合优先调度' : '已关闭剩余用量优先调度', 'ok');
    loadSettings();
  } catch(e) {
    toast('保存失败: ' + e.message, 'bad');
  } finally {
    if(btn) btn.disabled = false;
  }
}

async function saveRealmFallback(btn){
  const el = document.getElementById('setRealmFallback');
  const value = !!(el && el.checked);
  if(btn) btn.disabled = true;
  try {
    await postJSON('/settings/save', {realm_fallback_enabled: value});
    toast(value ? '已启用：国际版限流时回退到国内版' : '已关闭跨出口回退', 'ok');
    loadSettings();
  } catch(e) {
    toast('保存失败: ' + e.message, 'bad');
  } finally {
    if(btn) btn.disabled = false;
  }
}

async function saveWindowProbe(btn){
  const el = document.getElementById('setWindowProbe');
  const value = !!(el && el.checked);
  if(btn) btn.disabled = true;
  try {
    await postJSON('/settings/save', {window_probe: value});
    toast(value ? '已启用：额度窗口到点自动请求' : '已关闭额度窗口探针', 'ok');
    loadSettings();
  } catch(e) {
    toast('保存失败: ' + e.message, 'bad');
  } finally {
    if(btn) btn.disabled = false;
  }
}

async function saveAffinityStableKey(btn){
  const el = document.getElementById('setAffinityStableKey');
  const value = !!(el && el.checked);
  if(btn) btn.disabled = true;
  try {
    await postJSON('/settings/save', {affinity_stable_key_enabled: value});
    toast(value ? '已启用：会话键包含首条回复' : '已关闭：会话键只用前两条消息', 'ok');
    loadSettings();
  } catch(e) {
    toast('保存失败: ' + e.message, 'bad');
  } finally {
    if(btn) btn.disabled = false;
  }
}

/* 账号级并发上限：0 = 不限，1..10 = 每账号同时几个。后端只接受整数，
   空值/小数/非数字就地拦下，不送上去换 400。 */
async function saveAccountConcurrent(btn){
  const el = document.getElementById('setAccountConcurrent');
  const raw = (el && el.value !== '') ? Number(el.value) : NaN;
  const value = Math.floor(raw);
  if(!isFinite(value) || value < 0 || value > 10){
    toast('请输入 0 到 10 的整数（0 = 不限）', 'bad');
    return;
  }
  if(btn) btn.disabled = true;
  try {
    await postJSON('/settings/save', {account_max_concurrent: value});
    toast(value > 0 ? ('已保存：每个账号同时最多 ' + value + ' 个请求') : '已保存：账号并发不限', 'ok');
    loadSettings();
  } catch(e) {
    toast('保存失败: ' + e.message, 'bad');
  } finally {
    if(btn) btn.disabled = false;
  }
}

async function saveEgressBackoff(btn){
  const el = document.getElementById('setEgressBackoff');
  const value = !!(el && el.checked);
  if(btn) btn.disabled = true;
  try {
    await postJSON('/settings/save', {egress_backoff_enabled: value});
    toast(value ? '已启用：出口级瞬时失败退避' : '已关闭出口级瞬时失败退避', 'ok');
    loadSettings();
  } catch(e) {
    toast('保存失败: ' + e.message, 'bad');
  } finally {
    if(btn) btn.disabled = false;
  }
}

async function savePoolSeparation(btn){
  const el = document.getElementById('setPoolSeparation');
  const value = !!(el && el.checked);
  if(btn) btn.disabled = true;
  try {
    await postJSON('/settings/save', {pool_separation_enabled: value});
    toast(value ? '已启用：按号池标签限制派发'
                : '已关闭：所有账号都可服务文本与媒体', 'ok');
    if(typeof loadSettings === 'function') await loadSettings();
    else applyPoolSeparationUi(value);
  } catch(e) {
    toast('保存失败: ' + e.message, 'bad');
  } finally {
    if(btn) btn.disabled = false;
  }
}

async function saveRestrictionHold(btn){
  const el = document.getElementById('setRestrictionHoldSeconds');
  const val = parseInt(el ? el.value : '1800', 10);
  if(isNaN(val) || val < 0){
    toast('暂停时长必须为非负整数', 'bad');
    return;
  }
  if(btn) btn.disabled = true;
  try {
    await postJSON('/settings/save', {restriction_hold_seconds: val});
    toast(val <= 0 ? '已关闭风控连坐暂停' : '已保存连坐暂停时长: ' + val + ' 秒', 'ok');
    loadSettings();
  } catch(e) {
    toast('保存失败: ' + e.message, 'bad');
  } finally {
    if(btn) btn.disabled = false;
  }
}

async function resetRestrictionHold(btn){
  if(btn) btn.disabled = true;
  try {
    const res = await postJSON('/settings/restriction/reset', {});
    toast(res.message || '风控连坐暂停已立即解除', 'ok');
    loadSettings();
  } catch(e) {
    toast('解除失败: ' + e.message, 'bad');
  } finally {
    if(btn) btn.disabled = false;
  }
}

/* 用量聚合保留窗口（空间换时间）。后端只接受 >=1 的整数，且各有上限，所以
   先把输入收成整数再发；空值/小数/非数字就地拦下，不送上去换 400。 */
async function saveUsageKeep(btn){
  const hourEl = document.getElementById('setUsageHourKeep');
  const dayEl = document.getElementById('setUsageDayKeep');
  const hours = Math.floor(Number(hourEl && hourEl.value));
  const days = Math.floor(Number(dayEl && dayEl.value));
  if(!isFinite(hours) || hours < 1 || !isFinite(days) || days < 1){
    toast('请输入不小于 1 的整数', 'bad');
    return;
  }
  if(btn) btn.disabled = true;
  try {
    await postJSON('/settings/save', {usage: {hour_keep_hours: hours, day_keep_days: days}});
    toast('已保存：小时层 ' + hours + ' 小时 / 日桶 ' + days + ' 天', 'ok');
    loadSettings();
  } catch(e) {
    toast('保存失败: ' + e.message, 'bad');
  } finally {
    if(btn) btn.disabled = false;
  }
}
async function saveMaxPayload(btn){
  const el = document.getElementById('setMaxPayloadMB');
  const value = Number(el && el.value);
  if(!Number.isInteger(value) || value < 1 || value > 256){ toast('请输入 1 到 256 的整数 MB', 'bad'); return; }
  if(btn) btn.disabled = true;
  try {
    await postJSON('/settings/save', {max_payload_mb: value});
    toast('单请求体上限已保存', 'ok');
    loadSettings();
  } catch(e) { toast('保存失败: ' + e.message, 'bad'); }
  finally { if(btn) btn.disabled = false; }
}
/* 上游响应头超时。后端只接受 >=1 的整数秒，所以先把输入收成整数再发：空值、
   小数、非数字就地拦下，而不是送上去换一个 400 回来。 */
async function saveHeaderTimeout(btn){
  const el = document.getElementById('setHeaderTimeout');
  const value = Math.floor(Number(el && el.value));
  if(!isFinite(value) || value < 1){
    toast('请输入不小于 1 的整数秒', 'bad');
    return;
  }
  if(btn) btn.disabled = true;
  try {
    await postJSON('/settings/save', {upstream: {header_timeout_seconds: value}});
    toast('已保存：上游响应头超时 ' + value + ' 秒', 'ok');
    loadSettings();
  } catch(e) {
    toast('保存失败: ' + e.message, 'bad');
  } finally {
    if(btn) btn.disabled = false;
  }
}

/* ---- 设备 Token 与桌面 chat 兼容 ---- */
function applyDeviceTokenStatus(status){
  status = status || {};
  const source = status.source === 'literal' || status.source === 'file'
    ? status.source : 'none';
  const length = Number(status.length) || 0;
  const loaded = status.loaded === true;
  const file = typeof status.configured_file === 'string' ? status.configured_file : '';
  const input = document.getElementById('setDeviceTokenFile');
  if(input) input.value = file;

  const state = document.getElementById('setDeviceTokenState');
  if(state){
    if(source === 'literal'){
      state.textContent = loaded
        ? ('(字面值优先 · ' + length + ' 字符 · 已脱敏)')
        : '(字面值优先)';
      state.style.color = loaded ? 'var(--warn)' : 'var(--dim)';
    } else if(source === 'file'){
      state.textContent = loaded
        ? ('(已加载 · ' + length + ' 字符 · 已脱敏)')
        : '(文件未加载)';
      state.style.color = loaded ? 'var(--accent2)' : 'var(--warn)';
    } else {
      state.textContent = '(未配置)';
      state.style.color = 'var(--dim)';
    }
  }

  const meta = document.getElementById('setDeviceTokenMeta');
  if(meta){
    if(source === 'literal'){
      meta.textContent = 'settings.json 里的 device_token 字面值优先；文件路径仅作为后备。';
    } else if(source === 'file' && loaded){
      meta.textContent = '来源：文件；值已脱敏，只显示长度与加载状态。';
    } else if(source === 'file'){
      meta.textContent = '文件路径已配置，但当前没有读到内容；请检查路径、权限和文件内容。';
    } else {
      meta.textContent = '未配置设备 token，桌面端不会发送 X-Device-Token。';
    }
  }
}

async function saveDeviceTokenFile(btn){
  const input = document.getElementById('setDeviceTokenFile');
  const path = String(input && input.value || '').trim();
  if(btn) btn.disabled = true;
  try {
    const res = await postJSON('/settings/save', {
      upstream: {device_token_file: path},
    });
    if(res && res.device_token_status){
      applyDeviceTokenStatus(res.device_token_status);
    } else {
      loadSettings();
    }
    toast('设备 Token 文件路径已保存', 'ok');
  } catch(e) {
    toast('保存失败: ' + e.message, 'bad');
  } finally {
    if(btn) btn.disabled = false;
  }
}

async function reloadDeviceToken(btn){
  if(btn) btn.disabled = true;
  try {
    const res = await postJSON('/settings/device-token/reload', {});
    const status = (res && res.device_token_status) || {};
    applyDeviceTokenStatus(status);
    if(status.loaded === true){
      toast('设备 token 已重新加载', 'ok');
    } else {
      toast('设备 token 未加载，请检查文件路径和内容', 'warn');
    }
  } catch(e) {
    toast('重新加载失败: ' + e.message, 'bad');
  } finally {
    if(btn) btn.disabled = false;
  }
}

function applyDesktopChatCompat(enabled){
  enabled = enabled === true;
  const input = document.getElementById('setDesktopChatCompat');
  if(input) input.checked = enabled;
  const state = document.getElementById('setDesktopChatCompatState');
  if(state){
    state.textContent = enabled ? '(已启用)' : '(默认关闭)';
    state.style.color = enabled ? 'var(--accent2)' : 'var(--dim)';
  }
}

async function saveDesktopChatCompat(btn){
  const input = document.getElementById('setDesktopChatCompat');
  const enabled = !!(input && input.checked);
  if(btn) btn.disabled = true;
  try {
    const res = await postJSON('/settings/save', {
      desktop_chat_compat: enabled,
    });
    const stored = res && typeof res.desktop_chat_compat === 'boolean'
      ? res.desktop_chat_compat : enabled;
    applyDesktopChatCompat(stored);
    toast(stored ? '已启用：桌面 chat 兼容头' : '已关闭桌面 chat 兼容头', 'ok');
  } catch(e) {
    toast('保存失败: ' + e.message, 'bad');
  } finally {
    if(btn) btn.disabled = false;
  }
}

/* ---- 日志落库 ----
   开关与三条保留上限一次提交；上限框留空就发 null，服务端存成「不限」。
   大小框以 MB 输入，发出去时换算成字节（服务端一律以字节记）。 */
function capInputValue(id){
  const el = document.getElementById(id);
  if(!el) return null;
  const raw = String(el.value == null ? '' : el.value).trim();
  if(raw === '') return null;
  const n = Number(raw);
  if(!isFinite(n) || n <= 0) return null;
  return Math.floor(n);
}
function fillCapInput(id, value){
  const el = document.getElementById(id);
  if(!el) return;
  el.value = (value === null || value === undefined || value === '') ? '' : String(value);
}
function fillCapInputMB(id, bytes){
  const el = document.getElementById(id);
  if(!el) return;
  el.value = (bytes === null || bytes === undefined || bytes === '' || bytes <= 0)
    ? '' : String(Math.max(1, Math.round(bytes / 1048576)));
}
async function saveLogDb(btn){
  const enabledEl = document.getElementById('setLogDbEnabled');
  const rows = capInputValue('setLogDbMaxRows');
  const days = capInputValue('setLogDbMaxDays');
  const mb = capInputValue('setLogDbMaxMB');
  const payload = {
    log_db_enabled: !!(enabledEl && enabledEl.checked),
    log_db_max_rows: rows,
    log_db_max_days: days,
    log_db_max_bytes: mb === null ? null : mb * 1048576,
  };
  if(btn) btn.disabled = true;
  try {
    await postJSON('/settings/save', payload);
    toast(payload.log_db_enabled ? '已启用日志落库' : '已关闭日志落库', 'ok');
    loadSettings();
  } catch(e) {
    toast('保存失败: ' + e.message, 'bad');
  } finally {
    if(btn) btn.disabled = false;
  }
}

async function saveStatsTz(btn){
  const el = document.getElementById('setStatsTzBeijing');
  const payload = {stats_tz_beijing: !!(el && el.checked)};
  if(btn) btn.disabled = true;
  try {
    await postJSON('/settings/save', payload);
    toast(payload.stats_tz_beijing ? '已切换为北京时间统计' : '已恢复服务器时区统计', 'ok');
    loadSettings();
  } catch(e) {
    toast('保存失败: ' + e.message, 'bad');
  } finally {
    if(btn) btn.disabled = false;
  }
}

/* ---- 更新检查与手动安装 ----
   浏览器只请求本机面板接口，不直接下载更新包或访问 GitHub。安装状态由
   root-owned systemd 更新服务回报；自动检查开关永远不会自动安装。 */

/* 200 不等于成功：后端把「检查根本没跑起来」（ok=false）和「这一次查询失败」
   （last_error 非空）都放在 200 的响应体里回来。两处都要看，否则按钮会对着
   一次失败的检查报「已是最新版本」——这正是它以前做的事。 */
