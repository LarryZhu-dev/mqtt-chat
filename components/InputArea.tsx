
import React, { useState, useRef, useEffect } from 'react';
import { Send, Smile, Paperclip, X } from 'lucide-react';
import { compressImageFile } from '../utils/helpers';
import { EmojiPicker } from './EmojiPicker';
import './InputArea.css';

interface InputAreaProps {
  onSendMessage: (text: string, image?: File) => boolean | void;
  onSendFiles: (files: File[]) => void;
  replyingTo: { id: string; content: string; username: string } | null;
  onCancelReply: () => void;
  insertText?: { text: string; id: number } | null;
}

interface ImageDraft { id: string; file: File }

function ImagePreview({ file, remove }: { file: File; remove: () => void }) {
  const [url, setUrl] = useState('');
  useEffect(() => {
    const src = URL.createObjectURL(file);
    setUrl(src);
    return () => URL.revokeObjectURL(src);
  }, [file]);
  return <div className="composer-image">
    {url && <img src={url} alt={file.name} />}
    <button type="button" aria-label={`移除 ${file.name}`} onClick={remove}><X size={14} /></button>
  </div>;
}

function isImage(file: File) {
  return file.type.startsWith('image/') ||
    ((!file.type || file.type === 'application/octet-stream') && /\.(avif|bmp|gif|heic|heif|ico|jpe?g|jfif|png|svg|tiff?|webp)$/i.test(file.name));
}

export const InputArea: React.FC<InputAreaProps> = ({ onSendMessage, onSendFiles, replyingTo, onCancelReply, insertText }) => {
  const [text, setText] = useState('');
  const [images, setImages] = useState<ImageDraft[]>([]);
  const [preparing, setPreparing] = useState(0);
  const [showEmoji, setShowEmoji] = useState(false);
  const attachmentInput = useRef<HTMLInputElement>(null);
  const textAreaRef = useRef<HTMLTextAreaElement>(null);
  const emojiAnchor = useRef<HTMLDivElement>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    if (replyingTo) {
      textAreaRef.current?.focus();
    }
  }, [replyingTo?.id]);

  useEffect(() => {
    if (insertText) {
      setText(prev => prev + insertText.text);
      // Focus and move cursor to end
      if (textAreaRef.current) {
          textAreaRef.current.focus();
          // Timeout helps ensure focus happens after state update in some cases
          setTimeout(() => {
             const len = textAreaRef.current?.value.length || 0;
             textAreaRef.current?.setSelectionRange(len, len);
          }, 0);
      }
    }
  }, [insertText]);

  useEffect(() => {
    if (!showEmoji) return;
    const dismissOutside = (e: PointerEvent) => {
      if (!emojiAnchor.current?.contains(e.target as Node)) setShowEmoji(false);
    };
    const dismissEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setShowEmoji(false);
    };
    document.addEventListener('pointerdown', dismissOutside);
    document.addEventListener('keydown', dismissEscape);
    return () => {
      document.removeEventListener('pointerdown', dismissOutside);
      document.removeEventListener('keydown', dismissEscape);
    };
  }, [showEmoji]);

  const canSend = !preparing && (!!text.trim() || images.length > 0);
  const handleSend = () => {
    if (!canSend) return;
    if (!images.length && onSendMessage(text.trim()) === false) return;
    for (let i = 0; i < images.length; i++) {
      if (onSendMessage(i === 0 ? text.trim() : '', images[i].file) === false) {
        setImages(images.slice(i));
        if (i > 0) setText('');
        return;
      }
    }
    setText('');
    setImages([]);
    setShowEmoji(false);
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      handleSend();
    }
  };

  const addFiles = async (files: File[]) => {
    if (!files.length) return;
    setPreparing(count => count + 1);
    const drafts: ImageDraft[] = [];
    const attachments: File[] = [];
    try {
      for (const file of files) {
        if (!mounted.current) return;
        if (isImage(file)) {
          try {
            const compressed = await compressImageFile(file);
            drafts.push({id: crypto.randomUUID(), file: compressed});
            continue;
          } catch {
            // The browser may not have a decoder for this image format.
          }
        }
        attachments.push(file);
      }
      if (!mounted.current) return;
      if (drafts.length) setImages(prev => [...prev, ...drafts]);
      if (attachments.length) onSendFiles(attachments);
    } finally {
      if (mounted.current) setPreparing(count => count - 1);
    }
  };

  const handlePaste = (e: React.ClipboardEvent) => {
    const files = Array.from(e.clipboardData.files);
    if (files.length) {
      e.preventDefault();
      void addFiles(files);
    }
  };

  return (
    <div className="input-area-wrapper">
      <div className="input-area-content">
        
        {/* Reply Context */}
        {replyingTo && (
          <div className="animate-slide-up" style={{ 
              display: 'flex', alignItems: 'center', justifyContent: 'space-between', 
              backgroundColor: 'var(--bg-input)', padding: '8px 16px', borderRadius: '12px', 
              fontSize: '13px', borderLeft: '3px solid var(--accent)' 
          }}>
            <div style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', color: 'var(--text-secondary)' }}>
              回复 <span style={{ fontWeight: 'bold', color: 'var(--accent-text)' }}>{replyingTo.username}</span>: {replyingTo.content.substring(0, 50)}...
            </div>
            <button onClick={onCancelReply} className="btn-icon" style={{ padding: '4px' }}>
              <X size={14} />
            </button>
          </div>
        )}

        {images.length > 0 && <div className="composer-previews" aria-label="待发送图片">
          {images.map(({id, file}) => <ImagePreview key={id} file={file}
            remove={() => setImages(drafts => drafts.filter(draft => draft.id !== id))} />)}
        </div>}
        <div className="composer-row">
          <div className="composer-emoji-anchor" ref={emojiAnchor}>
            <button type="button" className="btn-icon composer-action" title="表情" aria-label="表情"
              aria-expanded={showEmoji} onClick={() => setShowEmoji(open => !open)}><Smile size={22}/></button>
            {showEmoji && <div className="composer-emoji-popover animate-fade-in">
              <EmojiPicker onSelect={emoji => { setText(prev => prev + emoji); textAreaRef.current?.focus(); }}
                onClose={() => setShowEmoji(false)} />
            </div>}
          </div>
          <button type="button" className="btn-icon composer-action" title="发送图片或文件" aria-label="发送图片或文件"
            onClick={() => attachmentInput.current?.click()}><Paperclip size={22}/></button>
          <input type="file" multiple hidden ref={attachmentInput} onChange={e => {
            const files = Array.from(e.currentTarget.files ?? []);
            e.currentTarget.value = '';
            void addFiles(files);
          }} />

          <div className="chat-textarea-container">
            <textarea
              maxLength={8000}
              ref={textAreaRef}
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={handleKeyDown}
              onPaste={handlePaste}
              placeholder="发送消息..."
              className="chat-textarea custom-scrollbar"
              rows={1}
            />
          </div>

          <button type="button" className="btn-icon composer-action composer-send" title="发送" aria-label="发送"
            disabled={!canSend} onClick={handleSend}>
            <Send size={20} fill={canSend ? 'currentColor' : 'none'} />
          </button>
        </div>
      </div>
    </div>
  );
};
