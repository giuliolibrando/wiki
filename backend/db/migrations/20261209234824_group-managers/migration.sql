CREATE TABLE "groupManagers" (
	"groupId" uuid,
	"userId" uuid,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "groupManagers_pkey" PRIMARY KEY("groupId","userId")
);
--> statement-breakpoint
CREATE INDEX "groupManagers_userId_idx" ON "groupManagers" ("userId");--> statement-breakpoint
ALTER TABLE "groupManagers" ADD CONSTRAINT "groupManagers_groupId_groups_id_fkey" FOREIGN KEY ("groupId") REFERENCES "groups"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "groupManagers" ADD CONSTRAINT "groupManagers_userId_users_id_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE;