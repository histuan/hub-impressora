import type { BrandId } from "@lapin/shared";

export interface BrandUiCopy {
  readonly loginHeading: string;
  readonly loginFooterNote: string;
  readonly hubPopoverTitle: string;
  readonly uploadNotePlaceholder: string;
  readonly uploadQueuedAheadDesc: string;
  readonly adminSubtitle: string;
  readonly adminUsersTitle: string;
  readonly marlinDevicePathHint: string;
  readonly profileUsernameHint: string;
}

export const BRAND_UI_COPY: Record<BrandId, BrandUiCopy> = {
  seal: {
    loginHeading: "Entrar no Seal Print Hub",
    loginFooterNote:
      "Não há auto-cadastro público. Solicite a criação da conta a um administrador.",
    hubPopoverTitle: "Servidor do Hub",
    uploadNotePlaceholder: "Ex.: usar PLA preto ou peça do projeto",
    uploadQueuedAheadDesc:
      "Adicione esta peça à fila compatível para manter a ordem das impressões.",
    adminSubtitle:
      "Gerencie impressoras cadastradas, limites físicos e contas de usuários do Hub.",
    adminUsersTitle: "Usuários cadastrados",
    marlinDevicePathHint:
      "Use /dev/serial/by-path/... (caminho USB físico estável)",
    profileUsernameHint:
      "O login é definido por um administrador e não pode ser alterado aqui.",
  },
  lapin: {
    loginHeading: "Entrar no LAPIN Print Hub",
    loginFooterNote:
      "Não há auto-cadastro público. Solicite a criação da conta a um administrador do LAPIN.",
    hubPopoverTitle: "Servidor do laboratório",
    uploadNotePlaceholder: "Ex.: usar PLA preto ou peça do TCC",
    uploadQueuedAheadDesc:
      "Adicione esta peça à fila compatível para manter a ordem do laboratório.",
    adminSubtitle:
      "Gerencie impressoras cadastradas, limites físicos e contas de usuários do LAPIN.",
    adminUsersTitle: "Usuários do LAPIN",
    marlinDevicePathHint: "Use /dev/serial/by-path/... ou /dev/lapin-...",
    profileUsernameHint:
      "O login é definido pelo administrador do laboratório e não pode ser alterado aqui.",
  },
};

export function getBrandUiCopy(brandId: BrandId): BrandUiCopy {
  return BRAND_UI_COPY[brandId];
}
