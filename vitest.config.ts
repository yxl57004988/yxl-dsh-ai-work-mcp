import { defineConfig } from 'vitest/config'

/**
 * 用线程池而不是默认的 forks 池。
 *
 * 原因：本机文件策略下，子进程 + 管道 stdio（forks 池的做法）会以 spawn EPERM 失败，
 * 测试文件根本起不来。线程池用 worker_threads，不经管道，能正常跑。
 * 若你的环境没有这个限制，把 pool 换成 'forks' 也可以。
 */
export default defineConfig({
  test: {
    pool: 'threads',
    include: ['test/**/*.test.ts'],
  },
})
