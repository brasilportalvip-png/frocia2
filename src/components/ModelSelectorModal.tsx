import React, { useEffect, useRef } from 'react';
import { Sparkles, Zap, Cpu, Check } from 'lucide-react';

export interface AIModelOption {
  id: string;
  name: string;
  provider: string;
  description: string;
  badge: string;
  speed: 'Rápida' | 'Balanceada' | 'Profunda';
  recommendedFor: string;
  icon: React.ComponentType<{ className?: string }>;
}

/** Escolha padrão: o servidor decide o melhor modelo para cada pedido. */
export const AUTO_MODEL_ID = 'auto';

/** Só entram aqui opções que o servidor executa de verdade. */
export const AI_MODELS: AIModelOption[] = [
  {
    id: AUTO_MODEL_ID,
    name: 'Automático',
    provider: 'Froc.IA',
    description: 'A Froc.IA escolhe o melhor modelo para cada pedido e troca sozinha se um deles falhar.',
    badge: 'Recomendado',
    speed: 'Balanceada',
    recommendedFor: 'Tudo: conversas, código, pesquisas e sites',
    icon: Sparkles,
  },
  {
    id: 'gemini-3.6-flash',
    name: 'Gemini 3.6 Flash',
    provider: 'Google',
    description: 'Usa sempre este modelo nas conversas e nas alterações de site.',
    badge: 'Fixo',
    speed: 'Rápida',
    recommendedFor: 'Quem prefere respostas sempre do mesmo modelo',
    icon: Zap,
  },
];

interface ModelSelectorModalProps {
  isOpen: boolean;
  onClose: () => void;
  selectedModel: string;
  onSelectModel: (modelId: string) => void;
}

export const ModelSelectorModal: React.FC<ModelSelectorModalProps> = ({
  isOpen,
  onClose,
  selectedModel,
  onSelectModel,
}) => {
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  // onClose chega como função nova a cada render do Header: guardada em ref para o efeito
  // rodar só ao abrir/fechar (senão o foco pularia para o botão fechar a cada render).
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!isOpen) return;

    const previouslyFocused = document.activeElement as HTMLElement | null;
    window.requestAnimationFrame(() => {
      closeButtonRef.current?.focus();
    });

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onCloseRef.current();
        return;
      }

      if (e.key === 'Tab' && dialogRef.current) {
        const focusable = Array.from(
          dialogRef.current.querySelectorAll<HTMLElement>(
            'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
          )
        );

        if (focusable.length === 0) {
          e.preventDefault();
          return;
        }

        const first = focusable[0];
        const last = focusable[focusable.length - 1];

        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      previouslyFocused?.focus();
    };
  }, [isOpen]);

  if (!isOpen) return null;

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby="model-selector-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 backdrop-blur-2xl p-4 animate-in fade-in duration-200"
    >
      <div className="w-full max-w-lg rounded-[32px] border border-white/20 bg-[#0a0a0e] p-6 shadow-2xl text-white space-y-6">
        <div className="flex items-center justify-between border-b border-white/10 pb-4">
          <div className="flex items-center gap-2.5">
            <Cpu className="w-5 h-5 text-amber-300" />
            <h3 id="model-selector-title" className="text-lg font-black text-white">Seletor de Modelos de Inteligência Artificial</h3>
          </div>
          <button
            ref={closeButtonRef}
            onClick={onClose}
            aria-label="Fechar seletor de modelos"
            className="text-white/50 hover:text-white glass-button p-2 rounded-full text-xs font-bold"
          >
            ✕
          </button>
        </div>

        <p className="text-xs text-white/60">
          Escolha o modelo de IA ideal para sua necessidade. O custo de cada pedido segue a tabela de créditos em Planos.
        </p>

        <div className="space-y-3">
          {AI_MODELS.map((model) => {
            const Icon = model.icon;
            const isSelected = selectedModel === model.id;

            return (
              <div
                key={model.id}
                role="button"
                tabIndex={0}
                aria-pressed={isSelected}
                onClick={() => {
                  onSelectModel(model.id);
                  onClose();
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onSelectModel(model.id);
                    onClose();
                  }
                }}
                className={`p-4 rounded-2xl border cursor-pointer transition-all flex items-start gap-3.5 relative ${
                  isSelected
                    ? 'border-amber-400 bg-amber-400/10 shadow-[0_0_20px_rgba(251,191,36,0.15)]'
                    : 'border-white/10 glass-panel hover:border-white/30 hover:bg-white/5'
                }`}
              >
                <div className={`p-2.5 rounded-xl shrink-0 ${isSelected ? 'bg-amber-400 text-black' : 'bg-white/10 text-amber-300'}`}>
                  <Icon className="w-5 h-5" />
                </div>

                <div className="flex-1 min-w-0 space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <h4 className="text-sm font-extrabold text-white flex items-center gap-2">
                      <span>{model.name}</span>
                      {isSelected && (
                        <span className="flex items-center gap-1 text-[10px] text-amber-300 font-bold bg-amber-400/20 px-2 py-0.5 rounded-full border border-amber-400/30">
                          <Check className="w-3 h-3" /> Ativo
                        </span>
                      )}
                    </h4>
                  </div>

                  <p className="text-xs text-white/70 leading-relaxed">{model.description}</p>

                  <div className="flex items-center gap-2 pt-1 text-[10px] text-white/60">
                    <span className="bg-white/10 px-2 py-0.5 rounded-md text-white/70 font-mono">{model.badge}</span>
                    <span>•</span>
                    <span>Recomendado para: {model.recommendedFor}</span>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
};
