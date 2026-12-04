import { z } from "zod";

export const UserRoleSchema = z.enum(["admin", "member"]);
export type UserRole = z.infer<typeof UserRoleSchema>;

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
