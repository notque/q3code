export type DiffScope = "turn" | "working-tree" | "branch";

export type FileDiffStatus = "added" | "modified" | "deleted" | "renamed" | "copied" | "untracked";

export interface FileDiffSummary {
  path: string;
  oldPath?: string;
  status: FileDiffStatus;
  additions: number;
  deletions: number;
  binary: boolean;
}

export interface DiffLine {
  type: "context" | "add" | "delete";
  content: string;
  oldLineNumber?: number;
  newLineNumber?: number;
}

export interface DiffHunk {
  header: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: DiffLine[];
}

export interface FileDiffPatch {
  path: string;
  oldPath?: string;
  status: FileDiffStatus;
  binary: boolean;
  additions: number;
  deletions: number;
  hunks: DiffHunk[];
  rawPatch?: string;
}

export interface InlineReviewComment {
  id: string;
  threadId: string;
  filePath: string;
  line: number;
  side: "old" | "new";
  body: string;
  resolved: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface WorktreeInfo {
  path: string;
  branch: string;
  headSha: string;
  isMain: boolean;
  isDirty: boolean;
  locked?: boolean;
}

export interface GitHookDigest {
  name: string;
  path: string;
  sha256: string;
  executable: boolean;
  approved: boolean;
  approvedAt?: string;
}

export interface GitStatusSummary {
  branch: string;
  headSha: string;
  upstream?: string;
  ahead: number;
  behind: number;
  staged: number;
  unstaged: number;
  untracked: number;
  conflicted: number;
  clean: boolean;
}
