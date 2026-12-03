export interface Context { dsName: string; dsSchema: string; env: string; runEnv: string; queueName?: string; teamName?: string }
export interface TabSnapshot { name: string; title: string; sql: string; cursor?: {line: number; ch: number}; limit?: number; ai?:import('./ai').AiSession }
export interface Workspace { tabs: TabSnapshot[]; active: string; context: Context; date: string; resultPageSize?: number; updatedAt: number }
export interface SqlEntry { id: string; title: string; sql: string; context: Context; date: string; time: number; userName?:string; operationTime?:string; mode?: string; rows?: number; error?: string; deleteKey?: {name:string;dsSchema:string;userId:string|number;teamName:string;sqlComment:string} }
export interface QueryRequest extends Context { sql: string; mode: 'normal' | 'listagg' | 'explain'; limit: number; rowSeparator: string; columnSeparator: string }
export interface QueryTable { columns: string[]; rows: (string | null)[][] }
export interface QueryResponse extends QueryTable { elapsed: number; mode: string; verified: boolean; auditCount: number }
export interface LocalState { workspace?: Workspace; recoveries?: Workspace[]; history: SqlEntry[]; saved: SqlEntry[]; savePrefix?:string }
export type Rpc = <T = unknown>(action: string, data?: unknown) => Promise<T>;
