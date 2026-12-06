import { z } from "zod";

export const UserRoleSchema = z.enum(["master_admin", "admin", "member"]);
export type UserRole = z.infer<typeof UserRoleSchema>;

export function isAdminRole(role: UserRole | null | undefined): boolean {
  return role === "admin" || role === "master_admin";
}

export function isMasterAdminRole(role: UserRole | null | undefined): boolean {
  return role === "master_admin";
}

export const UsernameSchema = z
  .string()
  .trim()
  .min(3)
  .max(32)
  .regex(/^[a-z0-9._-]+$/i);

export const SessionUserSchema = z.object({
  id: z.string().min(1),
  username: UsernameSchema,
  displayName: z.string().trim().min(1).max(80),
  role: UserRoleSchema,
  active: z.boolean(),
  createdAt: z.string().datetime(),
  avatarUpdatedAt: z.string().datetime().nullable().default(null),
});
export type SessionUser = z.infer<typeof SessionUserSchema>;

export const LoginInputSchema = z.object({
  username: UsernameSchema,
  password: z.string().min(1).max(128),
});
export type LoginInput = z.infer<typeof LoginInputSchema>;

export const CreateUserInputSchema = z.object({
  username: UsernameSchema,
  displayName: z.string().trim().min(1).max(80),
  password: z.string().min(8).max(128),
  role: UserRoleSchema.default("member"),
});
export type CreateUserInput = z.infer<typeof CreateUserInputSchema>;

export const UpdateUserInputSchema = z.object({
  displayName: z.string().trim().min(1).max(80).optional(),
  password: z.string().min(8).max(128).optional(),
  role: UserRoleSchema.optional(),
  active: z.boolean().optional(),
});
export type UpdateUserInput = z.infer<typeof UpdateUserInputSchema>;

export const UpdateMyProfileInputSchema = z.object({
  displayName: z.string().trim().min(1).max(80),
});
export type UpdateMyProfileInput = z.infer<typeof UpdateMyProfileInputSchema>;

export const ChangeMyPasswordInputSchema = z.object({
  currentPassword: z.string().min(1).max(128),
  newPassword: z.string().min(8).max(128),
});
export type ChangeMyPasswordInput = z.infer<typeof ChangeMyPasswordInputSchema>;
