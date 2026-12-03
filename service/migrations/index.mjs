/**
 * 数据迁移注册表
 *
 * 新增迁移：在此追加 { id, description, up({ dataDir }) }，并把 SCHEMA_VERSION +1。
 * 迁移必须幂等、只读写 dataDir、不访问网络。
 */
export const SCHEMA_VERSION = 1

export const MIGRATIONS = [
  {
    id: '0001-baseline',
    description: 'baseline: sessions/users/memory layout',
    async up() {
      // 当前版本没有结构变更；保留基线占位，后续迁移从这里开始。
    },
  },
]
