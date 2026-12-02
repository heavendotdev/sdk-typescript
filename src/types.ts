// The answers of the commands this SDK wraps, narrowed to the fields a
// program usually reads. Each is a schema of docs/openapi.json (named in
// its comment), which has every field; Heaven adds fields over time, and
// they arrive here too, untyped. Counters too large for a number are
// decimal strings; timestamps are RFC 3339.

/** Where an operation is. `accepted` is saved and unfinished; the rest are final. */
export type OperationState = "accepted" | "complete" | "failed" | "superseded";

/** An accepted change to one Computer (`Operation`). Work continues after the request disconnects. */
export interface Operation {
  id: string;
  kind: string;
  computer_id: string;
  revision: number;
  state: OperationState;
  created_at?: string;
  completed_at?: string;
  /** The recorded failure, for `failed`. */
  error_code?: string;
  /** What the failure means and the next step. */
  message?: string;
  /** Who asked for it, when that is not you. */
  by?: string;
}

/** A change spanning several Computers or account steps (`OperationGroup`): a pool snapshot, a split, an account deletion. */
export interface OperationGroup {
  id: string;
  kind: string;
  state: OperationState;
  operations: Operation[] | null;
  created_at: string;
  completed_at?: string;
  pool_id?: string;
  subject?: string;
  message?: string;
  steps?: unknown[];
}

/** `operation view`'s answer (`OperationViewResult`): an operation or an operation group. */
export interface OperationView {
  operation: Operation | OperationGroup;
}

/** A change to one Computer, accepted (`OperationResult`). */
export interface OperationResult {
  /** The change's request ID: send it again to get this answer again. */
  request_id: string;
  operation: Operation;
  /** The Computer's name, after a create, copy or reset. */
  name?: string;
  /** `ssh`/`scp` destination, `NAME@DOMAIN`. */
  ssh_dest?: string;
  /** The Computer's website. */
  url?: string;
  /** What else the change kept or changed. */
  notes?: string[];
  /** What a stop changes for the Computer's pool. */
  pool_note?: string;
}

/** A refusal inside a 200 answer that names several targets (`CommandError`). */
export interface ItemError {
  kind: string;
  message: string;
  [field: string]: unknown;
}

/** One Computer of a create that names several (`CreatedComputer`). */
export interface CreatedComputer {
  name?: string;
  ssh_dest?: string;
  url?: string;
  operation?: Operation;
  notes?: string[];
  error?: ItemError;
}

/** A create with `count` or `names`, or a dry run (`CreatedComputers`). */
export interface CreatedComputers {
  request_id: string;
  computers: CreatedComputer[] | null;
  dry_run?: boolean;
  /** Purchases await payment; Heaven creates the pool and Computers once it is paid. */
  waiting?: boolean;
  error?: ItemError;
  pool?: Record<string, unknown>;
  room?: Record<string, unknown>;
}

/** `create`'s answer (`CreateResult`): one Computer's operation, or one entry per Computer. */
export type CreateResult = OperationResult | CreatedComputers;

/** One Computer of a `delete` (`RemovalResult`). */
export interface RemovalResult {
  computer: { id: string; name: string };
  operation?: Operation;
  error?: ItemError;
  /** Whether support can restore its disk, and until when. */
  backup?: { restorable: boolean; backup_at?: string; until?: string };
}

/** `delete`'s answer (`RemovalResults`). */
export interface RemovalResults {
  request_id: string;
  results: RemovalResult[] | null;
  /** What deleting did to disks, snapshots, addresses and the name. */
  recovery?: string;
}

/** A Computer's state as Heaven reads intent and observation together. Show `state_message` beside it. */
export type ComputerState =
  | "checking"
  | "creating"
  | "degraded"
  | "deleting"
  | "failed"
  | "held"
  | "image_failed"
  | "moving"
  | "paused"
  | "preparing_image"
  | "resetting"
  | "restarting"
  | "running"
  | "starting"
  | "stopped"
  | "stopping"
  | "unknown";

/** One Computer of a list (`ComputerListEntry`). */
export interface ComputerListEntry {
  id: string;
  name: string;
  state: ComputerState;
  state_message?: string;
  /** Its pool's name, `-` when the pool is in another account. */
  pool?: string;
  pool_id?: string;
  /** Your role: `owner`, `admin`, `root`, `web`, ... */
  access?: string;
  ssh_dest?: string;
  url?: string;
  size?: { vcpus?: number; memory_mib?: number; disk_bytes?: number };
  image?: string;
  tags?: string[];
  created_at?: string;
}

/** `view`'s list (`ComputerList`). */
export interface ComputerList {
  computers: ComputerListEntry[] | null;
  /** How many Computers match the filters, on every page. */
  total: number;
  /** The `after` of the next page; absent on the last. */
  next?: string;
}

/** A Computer's saved settings and latest report (`ComputerView`). */
export interface ComputerView {
  computer: {
    id: string;
    name: string;
    pool_id: string;
    lifecycle: "active" | "deleting";
    desired_power: "frozen" | "running" | "stopped";
    image: string;
    tags?: string[];
    comment?: string;
    created_at: string;
    [field: string]: unknown;
  };
  state: ComputerState;
  state_message: string;
  access: string;
  owner_id: string;
  account_id: string;
  pool_name?: string;
  url?: string;
  ssh_dest?: string;
  ssh_host?: string;
  ssh_user?: string;
  [field: string]: unknown;
}

/** `view COMPUTER`'s answer (`InspectResult`): the Computer, its recent operations and the parts you may read. */
export interface InspectResult {
  computer: ComputerView;
  operations: Operation[] | null;
  access?: Record<string, unknown>;
  addresses?: Record<string, unknown>;
  ports?: Record<string, unknown>;
  snapshots?: Record<string, unknown>;
  /** Parts your credential or role may not read. */
  withheld?: string[];
  /** Parts that could not be read now. */
  unavailable?: string[];
}

/** A guest command's answer: its combined output and exit status. */
export interface ExecResult {
  /** Standard output and error together, at most 1 MiB. */
  output: Uint8Array;
  /** The command's exit status; 0 is success. */
  exitCode: number;
  /** `output` decoded as UTF-8. */
  text(): string;
}

/** A command's entry in the catalog (`CommandEntry`): its route and how it is retried. */
export interface CommandEntry {
  name: string;
  fields: string[] | null;
  /** `read`, `request-id` (takes a request ID) or `reconcile` (harmless to send again). */
  retry?: "read" | "request-id" | "reconcile";
  route?: { method: "GET" | "POST"; path: string; view?: string; action?: string };
  /** Its flags; one named `request-id` means it takes a request ID (`Idempotency-Key`). */
  flags?: { name: string; [field: string]: unknown }[];
  restricted: boolean;
  [field: string]: unknown;
}
