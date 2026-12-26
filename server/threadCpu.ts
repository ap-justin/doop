/** CPU time this thread has used, in milliseconds. Unlike the wall clock it stands still while the
 *  thread waits for a CPU: on a busy machine, under a container's quota, and in a virtual machine whose
 *  kernel leaves out the time its host took (Linux: CONFIG_PARAVIRT_TIME_ACCOUNTING). */
export function threadCpuMs(): number {
  const { user, system } = process.threadCpuUsage()
  return (user + system) / 1000
}
