import { useRef, useState, type DragEvent } from "react";
import { Icon } from "../../components/Icon.js";
import { formatFileSize } from "../../core/formatters.js";
import { STRINGS } from "../../strings/pt-br.js";

export interface GcodeDropzoneProps {
  pickedFile: File | null;
  disabled: boolean;
  onFilePicked: (file: File | undefined) => void;
  onClearFile: () => void;
}

export function GcodeDropzone({
  pickedFile,
  disabled,
  onFilePicked,
  onClearFile,
}: GcodeDropzoneProps) {
  const [dragging, setDragging] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const handleDrop = (e: DragEvent<HTMLLabelElement>) => {
    e.preventDefault();
    setDragging(false);
    if (disabled) return;
    onFilePicked(e.dataTransfer.files?.[0]);
  };

  return (
    <div className="step">
      <h2>{STRINGS.upload.step1Heading}</h2>
      <label
        className={`drop${dragging ? " drag" : ""}`}
        onDragEnter={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={handleDrop}
      >
        <input
          ref={fileInputRef}
          type="file"
          accept=".gcode,.gco,.g"
          disabled={disabled}
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.currentTarget.value = "";
            onFilePicked(file);
          }}
        />
        <span className="drop-ic" aria-hidden="true">
          <Icon name="upload" />
        </span>
        <span>
          <b>{STRINGS.upload.dropTitle}</b>
          {STRINGS.upload.dropSub}
        </span>
      </label>

      {pickedFile && (
        <div className="picked-file">
          <div className="grow">
            <span className="mono trunc" title={pickedFile.name}>
              {pickedFile.name}
            </span>
            <small className="muted">{formatFileSize(pickedFile.size)}</small>
          </div>
          <button
            type="button"
            className="copy-btn"
            disabled={disabled}
            aria-label={STRINGS.upload.removeFileAria}
            onClick={() => {
              if (fileInputRef.current) fileInputRef.current.value = "";
              onClearFile();
            }}
          >
            <Icon name="x" size="sm" />
          </button>
        </div>
      )}
    </div>
  );
}
