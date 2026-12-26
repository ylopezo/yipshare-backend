import {db} from "@/db/db.ts";
import {articles, loans, notifications, reportEvidences, reports, users} from "@/db/schema.ts";
import {alias} from "drizzle-orm/pg-core";
import {and, desc, eq, ne, or, sql} from "drizzle-orm";
import {ConflictError,ForbiddenError, NotFoundError} from "@/utils/errors";
import * as z from "zod";
import {CreateReportRequest, UpdateReportStateRequest} from "@/schema/reports.schema.ts";
import {notifyCondominiumAdmins} from "@/services/notifications.service.ts";


type CreateReportData = z.infer<typeof CreateReportRequest>;

export const createReport = async (authorId: string, {loanId, text}: CreateReportData, images: string[]) => {
    const [loan] = await db.select().from(loans).where(eq(loans.loanId, loanId)).limit(1);
    if (!loan) throw new NotFoundError("Loan not found");
    if (loan.lenderId !== authorId && loan.userId !== authorId)
        throw new ForbiddenError("Not part of this loan");
    if (loan.state === 'pending' || loan.state === 'rejected')
        throw new ForbiddenError("Loan has not been accepted yet");

    const [existingReport] = await db
        .select({id: reports.reportId})
        .from(reports)
        .where(and(eq(reports.authorId, authorId), eq(reports.loanId, loanId)))
        .limit(1);
    if (existingReport) throw new ConflictError("You have already reported this loan");

    return db.transaction(async (tx) => {
        const [report] = await tx.insert(reports).values({loanId, authorId, reportText: text}).returning();
        if (images) for (const image of images) {
            await tx.insert(reportEvidences).values({reportId: report!.reportId, image}).returning();
        }
        const [article] = await tx.select({name: articles.name, condominiumId: articles.condominiumId})
            .from(articles).where(eq(articles.articleId, loan.articleId));
        await notifyCondominiumAdmins(tx, article!.condominiumId, authorId, {
            header: 'Nuevo reporte',
            body: `Un vecino envió un reporte sobre el préstamo de «${article!.name}».`,
            action: {type: 'report_created', reportId: report!.reportId, condominiumId: article!.condominiumId},
        });
        return report;
    });

}

export const getReportsAboutLoan = async (userId: string) => db.select({
    id: reports.reportId,
    text: reports.reportText,
    state: reports.state,
    resolved: sql<boolean> `${reports.resolvedAt} IS NOT NULL`,
})
.from (reports)
.innerJoin(loans, eq(loans.loanId, reports.loanId))
.where(and(ne(reports.authorId, userId), or(eq(loans.userId, userId), eq(loans.lenderId, userId))))
.orderBy(desc(reports.reportId));

const author = alias(users, 'author');
const reported = alias(users, 'reported');

export const getCondominiumReports = async (condominiumId: string) => db
    .select({
        id: reports.reportId,
        reportedBy: author.username,
        reported: reported.username,
        text: reports.reportText,
        state: reports.state,
        images: sql<string[]>`coalesce((select array_agg(${reportEvidences.image}) from ${reportEvidences} where ${reportEvidences.reportId} = ${reports.reportId}), '{}')`,
    })
    .from(reports)
    .innerJoin(loans, eq(loans.loanId, reports.loanId))
    .innerJoin(articles, eq(articles.articleId, loans.articleId))
    .innerJoin(author, eq(author.userId, reports.authorId))
    .innerJoin(reported, eq(reported.userId,
        sql`CASE WHEN ${loans.lenderId} = ${reports.authorId} THEN ${loans.userId} ELSE ${loans.lenderId} END`))
    .where(eq(articles.condominiumId, condominiumId))
    .orderBy(desc(reports.reportId));

export const getAuthoredReports = async (authorId: string, condominiumId?: string) => db
    .select({
        id: reports.reportId,
        loanId: reports.loanId,
        article: articles.name,
        reported: reported.username,
        text: reports.reportText,
        state: reports.state,
    })
    .from(reports)
    .innerJoin(loans, eq(loans.loanId, reports.loanId))
    .innerJoin(articles, eq(articles.articleId, loans.articleId))
    .innerJoin(reported, eq(reported.userId,
        sql`CASE WHEN ${loans.lenderId} = ${reports.authorId} THEN ${loans.userId} ELSE ${loans.lenderId} END`))
    .where(and(
        eq(reports.authorId, authorId),
        condominiumId ? eq(articles.condominiumId, condominiumId) : undefined,
    ))
    .orderBy(desc(reports.reportId));

const REPORT_STATE_TEXT: Record<ReportState, string> = {
    pending: 'Pendiente',
    in_review: 'En revisión',
    resolved: 'Finalizado',
};

type ReportState = z.infer<typeof UpdateReportStateRequest>['state'];

export const updateReportState = async (condominiumId: string, reportId: string, state: ReportState, adminId: string) => {
    const [found] = await db
        .select({state: reports.state, authorId: reports.authorId, article: articles.name})
        .from(reports)
        .innerJoin(loans, eq(loans.loanId, reports.loanId))
        .innerJoin(articles, eq(articles.articleId, loans.articleId))
        .where(and(eq(reports.reportId, reportId), eq(articles.condominiumId, condominiumId)))
        .limit(1);
    if (!found) throw new NotFoundError("Report not found");

    const resolved = state === 'resolved';
    return db.transaction(async (tx) => {
        const [report] = await tx
            .update(reports)
            .set({state, resolvedAt: resolved ? new Date() : null, resolvedBy: resolved ? adminId : null})
            .where(eq(reports.reportId, reportId))
            .returning();
        if (found.state !== state) await tx.insert(notifications).values({
            userId: found.authorId,
            header: 'Tu reporte cambió de estado',
            body: `Tu reporte sobre el préstamo de «${found.article}» ahora está: ${REPORT_STATE_TEXT[state]}.`,
            action: {type: 'report_updated', reportId, state, condominiumId},
        });
        return report;
    });
}
