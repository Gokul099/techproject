import React, { useRef, useState } from 'react';
import { ArrowDown, ArrowUp, FileText, Loader2, Trash2, Upload } from 'lucide-react';

export interface UploadedDocumentItem {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  chunkCount: number;
  charCount: number;
  uploadedAt: string;
}

interface DocumentPanelProps {
  documents: UploadedDocumentItem[];
  maxUploadMb: number;
  isUploading: boolean;
  uploadStatusText: string | null;
  uploadError: string | null;
  onUploadFiles: (files: FileList | File[]) => void;
  onDeleteDocument: (docId: string) => void;
  onClearDocuments: () => void;
  onMoveDocument: (docId: string, direction: -1 | 1) => void;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function getFormatLabel(filename: string): string {
  const ext = filename.split('.').pop()?.toUpperCase();
  if (ext === 'PDF' || ext === 'DOCX' || ext === 'TXT' || ext === 'MD') return ext;
  return 'DOC';
}

export const DocumentPanel: React.FC<DocumentPanelProps> = ({
  documents,
  maxUploadMb,
  isUploading,
  uploadStatusText,
  uploadError,
  onUploadFiles,
  onDeleteDocument,
  onClearDocuments,
  onMoveDocument,
}) => {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      onUploadFiles(e.dataTransfer.files);
    }
  };

  return (
    <aside
      id="knowledge-base"
      className="flex h-full flex-col border-t border-slate-800/80 bg-[#0C1220] lg:border-t-0 lg:border-l"
    >
      <div className="flex items-center justify-between border-b border-slate-800/80 px-5 py-4">
        <div>
          <h2 className="font-display text-sm font-semibold text-slate-100">Knowledge Base</h2>
          <p className="mt-0.5 text-xs text-slate-400 tabular-nums">
            {documents.length} {documents.length === 1 ? 'document' : 'documents'} indexed
          </p>
        </div>
        {documents.length > 0 && (
          <button
            type="button"
            onClick={onClearDocuments}
            className="text-xs font-medium text-slate-400 transition-colors hover:text-rose-400 whitespace-nowrap shrink-0"
          >
            Clear all
          </button>
        )}
      </div>

      <div className="p-4">
        <input
          ref={inputRef}
          type="file"
          multiple
          accept=".pdf,.docx,.txt,.md,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,text/plain"
          className="hidden"
          onChange={(e) => {
            if (e.target.files && e.target.files.length > 0) {
              onUploadFiles(e.target.files);
              e.target.value = '';
            }
          }}
        />

        <button
          type="button"
          disabled={isUploading}
          onClick={() => inputRef.current?.click()}
          onDragOver={(e) => {
            e.preventDefault();
            setIsDragging(true);
          }}
          onDragLeave={() => setIsDragging(false)}
          onDrop={handleDrop}
          className={`flex w-full flex-col items-center justify-center rounded-xl border border-dashed px-4 py-5 text-center transition-colors ${
            isDragging
              ? 'border-cyan-400 bg-cyan-500/10'
              : 'border-slate-700/80 bg-slate-900/50 hover:border-cyan-500/60 hover:bg-slate-900'
          } disabled:cursor-not-allowed disabled:opacity-60`}
        >
          {isUploading ? (
            <Loader2 className="h-5 w-5 animate-spin text-cyan-400" />
          ) : (
            <Upload className="h-5 w-5 text-cyan-400" />
          )}
          <span className="mt-2.5 text-sm font-medium text-slate-200">
            {isUploading ? 'Indexing document...' : 'Upload PDF, DOCX, or TXT'}
          </span>
          <span className="mt-1 text-xs text-slate-400 tabular-nums">
            Drop files or click to browse · Max {maxUploadMb} MB
          </span>
        </button>

        {uploadStatusText && (
          <p className="mt-2.5 text-xs text-cyan-300" role="status">
            {uploadStatusText}
          </p>
        )}

        {uploadError && (
          <p className="mt-2.5 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300" role="alert">
            {uploadError}
          </p>
        )}
      </div>

      <div className="flex-1 overflow-y-auto px-4 pb-4">
        {documents.length === 0 ? (
          <div className="mt-4 rounded-xl border border-slate-800/80 bg-slate-900/30 p-4 text-center">
            <p className="text-sm font-medium text-slate-300">No documents uploaded yet</p>
            <p className="mt-1 text-xs leading-relaxed text-slate-400">
              Upload PDF, DOCX, or TXT files to enable Document AI Q&A and live voice document retrieval.
            </p>
          </div>
        ) : (
          <ul className="divide-y divide-slate-800/70">
            {documents.map((doc, index) => (
              <li key={doc.id} className="group flex items-start justify-between gap-3 py-3">
                <div className="flex min-w-0 items-start gap-2.5">
                  <FileText className="mt-0.5 h-4 w-4 shrink-0 text-cyan-400" />
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium text-slate-200" title={doc.name}>
                      {doc.name}
                    </p>
                    <p className="mt-0.5 font-mono text-[11px] text-slate-400 tabular-nums">
                      {getFormatLabel(doc.name)} · {formatSize(doc.sizeBytes)} · {doc.chunkCount} chunks
                    </p>
                  </div>
                </div>
                <div className="flex shrink-0 items-center">
                  <button
                    type="button"
                    onClick={() => onMoveDocument(doc.id, -1)}
                    disabled={index === 0}
                    aria-label={`Move ${doc.name} up`}
                    className="rounded p-1 text-slate-500 hover:bg-slate-800 hover:text-cyan-300 disabled:opacity-25"
                  >
                    <ArrowUp className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => onMoveDocument(doc.id, 1)}
                    disabled={index === documents.length - 1}
                    aria-label={`Move ${doc.name} down`}
                    className="rounded p-1 text-slate-500 hover:bg-slate-800 hover:text-cyan-300 disabled:opacity-25"
                  >
                    <ArrowDown className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => onDeleteDocument(doc.id)}
                    aria-label={`Remove ${doc.name}`}
                    className="rounded p-1.5 text-slate-500 transition-colors hover:bg-slate-800 hover:text-rose-400"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </aside>
  );
};
