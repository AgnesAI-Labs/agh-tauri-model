// 「模型」设置面板（AGH 客户端入口）。
//
// 来源：source/src/client/register/models.ts 把 ModelsSection 注册为 settings.section 'models'，
// 由 ProviderEditor / ModelListEditor / CustomProviderCard / ApiKeyInput 编辑 provider、模型列表与
// 凭据引用，写入走 src/client/models/operations.ts 的 remote.settings.mutate /
// remote.credentials.set / remote.credentials.unset。
//
// AGH 等价写法：浏览器侧不直接访问桌面端端口，也不依赖桌面端专用的 `remote` 服务；面板通过
// ctx.agnes.services.call 走宿主同源中继，调用 index.mjs 注册的 profile 服务
// （model.settings.read / model.settings.mutate / model.credential.*），由后端读写同一份
// settings.yaml 与本地凭据引用表。面板负责 provider 卡片、baseURL / apiKeyEnv 编辑、模型列表
// 增删，以及密钥的保存与删除。
import { createElement as h, useCallback, useEffect, useState } from 'react'

const NS = 'models'
const LOCALE_NS = 'agh-tauri-model'

const locale = {
  'section.title': '模型',
  'section.group': '应用',
  'panel.providers': '模型 provider',
  'panel.addProvider': '添加 provider',
  'panel.addModel': '添加模型',
  'panel.remove': '删除',
  'panel.reload': '重新加载',
  'panel.busy': '正在同步模型设置…',
  'panel.conflict': '模型配置已被其他窗口修改，请重新加载后再提交。',
  'panel.credentialSave': '保存密钥',
  'panel.credentialRemove': '删除密钥',
  'panel.credentialConfigured': '已配置',
  'panel.credentialMissing': '未配置',
  'panel.keyValue': '密钥值',
}

function describeError(error) {
  return error instanceof Error ? error.message : String(error)
}

const call = (ctx, name, input) => ctx.agnes.services.call(name, input ?? {})

export function ModelsSection({ ctx }) {
  const [view, setView] = useState(undefined)
  const [error, setError] = useState(undefined)
  const [busy, setBusy] = useState(false)
  const [credentials, setCredentials] = useState({})

  const reload = useCallback(async () => {
    setBusy(true)
    try {
      const response = await call(ctx, 'model.settings.read', { ns: NS })
      const value = response?.value ?? {}
      setView(value)
      setError(undefined)
      const refs = Object.values(value.providers ?? {})
        .map(profile => profile?.apiKeyEnv)
        .filter(ref => typeof ref === 'string' && ref.length > 0)
      const described = {}
      for (const ref of refs) {
        try {
          described[ref] = await call(ctx, 'model.credential.describe', { ref })
        }
        catch {
          described[ref] = { configured: false }
        }
      }
      setCredentials(described)
    }
    catch (cause) {
      setError(describeError(cause))
    }
    finally {
      setBusy(false)
    }
  }, [ctx])

  useEffect(() => {
    void reload()
  }, [reload])

  const mutate = useCallback(async (ops) => {
    setBusy(true)
    try {
      const response = await call(ctx, 'model.settings.mutate', { ns: NS, ops })
      if (response?.ok === false) {
        setError(response.error?.code === 'settings/conflict' ? locale['panel.conflict'] : response.error?.message ?? '写入模型设置失败')
        return
      }
      await reload()
    }
    catch (cause) {
      const message = describeError(cause)
      setError(/revision/.test(message) ? locale['panel.conflict'] : message)
    }
    finally {
      setBusy(false)
    }
  }, [ctx, reload])

  const saveCredential = useCallback(async (ref, value) => {
    if (typeof ref !== 'string' || ref.length === 0) {
      setError('请先填写 apiKeyEnv 引用名，再保存密钥。')
      return
    }
    setBusy(true)
    try {
      await call(ctx, 'model.credential.set', { ref, value })
      await reload()
    }
    catch (cause) {
      setError(describeError(cause))
    }
    finally {
      setBusy(false)
    }
  }, [ctx, reload])

  const removeCredential = useCallback(async (ref) => {
    setBusy(true)
    try {
      await call(ctx, 'model.credential.unset', { ref })
      await reload()
    }
    catch (cause) {
      setError(describeError(cause))
    }
    finally {
      setBusy(false)
    }
  }, [ctx, reload])

  const providers = view?.providers ?? {}
  const cards = Object.entries(providers).map(([key, profile]) => {
    const baseURL = typeof profile?.baseURL === 'string' ? profile.baseURL : ''
    const apiKeyEnv = typeof profile?.apiKeyEnv === 'string' ? profile.apiKeyEnv : ''
    const models = Array.isArray(profile?.models) ? profile.models : []
    const described = apiKeyEnv.length === 0 ? undefined : credentials[apiKeyEnv]
    return h(
      'div',
      { className: 'agh-tauri-model__card', key, 'data-provider': key },
      h('div', { className: 'agh-tauri-model__label' }, key),
      h('div', { className: 'agh-tauri-model__row' },
        h('span', { className: 'agh-tauri-model__label' }, 'baseURL'),
        h('input', {
          className: 'agh-tauri-model__input',
          defaultValue: baseURL,
          placeholder: 'https://api.example.com/v1',
          onBlur: event => void mutate([{ op: 'set', path: ['providers', key, 'baseURL'], value: event.target.value.trim() }]),
        })),
      h('div', { className: 'agh-tauri-model__row' },
        h('span', { className: 'agh-tauri-model__label' }, 'apiKeyEnv'),
        h('input', {
          className: 'agh-tauri-model__input',
          defaultValue: apiKeyEnv,
          placeholder: 'EXAMPLE_API_KEY',
          onBlur: event => void mutate([{ op: 'set', path: ['providers', key, 'apiKeyEnv'], value: event.target.value.trim() }]),
        })),
      h('div', { className: 'agh-tauri-model__row' },
        h('span', { className: 'agh-tauri-model__label' },
          described?.configured === true ? locale['panel.credentialConfigured'] : locale['panel.credentialMissing']),
        h('input', { className: 'agh-tauri-model__input', type: 'password', placeholder: locale['panel.keyValue'], id: `credential-${key}` }),
        h('button', {
          type: 'button',
          className: 'agh-tauri-model__button',
          onClick: (event) => {
            const input = event?.target?.previousSibling ?? null
            void saveCredential(apiKeyEnv, input?.value ?? '')
            if (input !== null) input.value = ''
          },
        }, locale['panel.credentialSave']),
        h('button', {
          type: 'button',
          className: 'agh-tauri-model__button agh-tauri-model__button--danger',
          onClick: () => void removeCredential(apiKeyEnv),
        }, locale['panel.credentialRemove'])),
      ...models.map((model, index) => h('div', { className: 'agh-tauri-model__row', key: `${key}-${index}` },
        h('input', {
          className: 'agh-tauri-model__input',
          defaultValue: typeof model === 'string' ? model : model?.id ?? '',
          onBlur: event => void mutate([{ op: 'set', path: ['providers', key, 'models', index], value: event.target.value.trim() }]),
        }),
        h('button', {
          type: 'button',
          className: 'agh-tauri-model__button agh-tauri-model__button--danger',
          onClick: () => void mutate([{ op: 'unset', path: ['providers', key, 'models', index] }]),
        }, locale['panel.remove']))),
      h('button', {
        type: 'button',
        className: 'agh-tauri-model__button',
        onClick: () => void mutate([{ op: 'set', path: ['providers', key, 'models', models.length], value: '' }]),
      }, locale['panel.addModel']),
    )
  })

  return h('section', { className: 'agh-tauri-model', 'data-settings-section': NS },
    h('h3', { className: 'agh-tauri-model__label' }, locale['panel.providers']),
    busy ? h('div', { className: 'agh-tauri-model__hint' }, locale['panel.busy']) : null,
    error === undefined ? null : h('div', { className: 'agh-tauri-model__error', role: 'alert' }, error),
    ...cards,
    h('button', {
      type: 'button',
      className: 'agh-tauri-model__button',
      onClick: () => void mutate([{ op: 'set', path: ['providers', `provider-${Object.keys(providers).length + 1}`], value: { baseURL: '', apiKeyEnv: '', models: [] } }]),
    }, locale['panel.addProvider']),
    h('button', { type: 'button', className: 'agh-tauri-model__button', onClick: () => void reload() }, locale['panel.reload']))
}

export function apply(ctx) {
  const slots = ctx?.slots
  if (slots === undefined || slots === null || typeof slots.inject !== 'function' || typeof slots.register !== 'function')
    return undefined
  if (typeof ctx.locale?.extend === 'function')
    ctx.locale.extend(LOCALE_NS, locale)
  const publicConfig = ctx?.publicConfig ?? {}
  return ctx.effect(() => slots.inject('settings.section', () => slots.register(
    {
      name: 'settings.section',
      id: 'agh-tauri-model-models',
      group: publicConfig.group || 'application',
      order: Number.isFinite(publicConfig.sectionOrder) ? publicConfig.sectionOrder : 54,
      icon: publicConfig.icon || 'sliders',
      titleKey: 'section.title',
      groupTitleKey: 'section.group',
      locale: LOCALE_NS,
    },
    ModelsSection,
  )))
}
