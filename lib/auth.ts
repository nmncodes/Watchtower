import NextAuth from "next-auth";
import Credentials from "next-auth/providers/credentials";
import { PrismaAdapter } from "@auth/prisma-adapter";
import { prisma } from "@/lib/prisma";
import bcrypt from "bcryptjs";
import { authConfig } from "@/lib/auth.config";
import Google from "next-auth/providers/google";
import { consume } from "@/lib/rate-limit";


export const { handlers, auth, signIn, signOut } = NextAuth({
  ...authConfig,
  adapter: PrismaAdapter(prisma) as any,
  providers: [
    Google({
      clientId: process.env.GOOGLE_CLIENT_ID!,
      clientSecret: process.env.GOOGLE_CLIENT_SECRET!,
      
    }) , 
    Credentials({
      name: "credentials",
      credentials: {
        email: { label: "Email", type: "email" },
        password: { label: "Password", type: "password" },
      },
      async authorize(credentials) {
        if (!credentials?.email || !credentials?.password) return null;

        // Per account, so guessing one password from many addresses is limited too
        const attempts = await consume(`login-${String(credentials.email).toLowerCase()}`, 10, 15 * 60_000);
        if (!attempts.success) return null;

        const user = await prisma.user.findUnique({
          where: { email: credentials.email as string },
        });

        if (!user || !user.password) return null;

        const valid = await bcrypt.compare(
          credentials.password as string,
          user.password
        );

        if (!valid) return null;

        const adminEmail = process.env.ADMIN_EMAIL?.trim().toLowerCase();
        const isAdmin = user.role === "ADMIN" || Boolean(adminEmail && user.email?.toLowerCase() === adminEmail);

        return {
          id: user.id,
          email: user.email,
          name: user.name,
          image: user.image,
          role: isAdmin ? "ADMIN" : user.role,
        };
      },
    }),
  ],
});
