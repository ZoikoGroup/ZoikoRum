"""platform fee schedules, buyer-paid fees (closure addendum R3)

Existing rows keep today's rule: the fee is taken from the professional's release.

Revision ID: a2b3c4d5e6f8
Revises: f1a2b3c4d5e7
Create Date: 2026-12-29 16:00:00
"""
from __future__ import annotations

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

from zoikorum.shared.ddl import append_only_trigger

revision = 'a2b3c4d5e6f8'
down_revision = 'f1a2b3c4d5e7'
branch_labels = None
depends_on = None

MINOR = (('accounts', 'fee_held_minor'), ('allocations', 'buyer_fee_minor'), ('fundings', 'fee_minor'), ('releases', 'buyer_fee_minor'))


def upgrade() -> None:
    op.create_table(
        'fee_schedules',
        sa.Column('version', sa.Integer(), nullable=False),
        sa.Column('payer', sa.String(length=20), nullable=False),
        sa.Column('rate_bps', sa.Integer(), nullable=False),
        sa.Column('effective_from', sa.DateTime(timezone=True), nullable=False),
        sa.Column('authority', sa.String(length=500), nullable=False),
        sa.Column('requested_by', sa.UUID(), nullable=False),
        sa.Column('approved_by', sa.UUID(), nullable=False),
        sa.Column('id', sa.UUID(), nullable=False),
        sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
        sa.CheckConstraint("payer IN ('BUYER', 'PROFESSIONAL')", name=op.f('ck_fee_schedules_payer')),
        sa.CheckConstraint('rate_bps BETWEEN 0 AND 3000', name=op.f('ck_fee_schedules_rate')),
        sa.PrimaryKeyConstraint('id', name=op.f('pk_fee_schedules')),
        sa.UniqueConstraint('version', name=op.f('uq_fee_schedules_version')),
        schema='escrow',
    )
    for stmt in append_only_trigger('escrow.fee_schedules'):
        op.execute(stmt)
    for table, column in MINOR:
        op.add_column(table, sa.Column(column, sa.BigInteger(), server_default='0', nullable=False), schema='escrow')
    for table in ('accounts', 'releases'):
        op.add_column(table, sa.Column('fee_payer', sa.String(length=20), server_default='PROFESSIONAL', nullable=False), schema='escrow')
    op.add_column('accounts', sa.Column('fee_schedule_id', sa.UUID(), nullable=True), schema='escrow')
    op.create_check_constraint(
        op.f('ck_releases_fee_charged_once'), 'releases',
        "(fee_payer = 'PROFESSIONAL' AND buyer_fee_minor = 0) OR (fee_payer = 'BUYER' AND fee_minor = 0)", schema='escrow')
    op.create_check_constraint(op.f('ck_releases_net'), 'releases', 'net_minor = gross_minor - fee_minor', schema='escrow')
    op.add_column('proposals', sa.Column('fee_quote', postgresql.JSONB(astext_type=sa.Text()), nullable=True), schema='proposal')


def downgrade() -> None:
    op.drop_column('proposals', 'fee_quote', schema='proposal')
    op.drop_constraint(op.f('ck_releases_net'), 'releases', schema='escrow', type_='check')
    op.drop_constraint(op.f('ck_releases_fee_charged_once'), 'releases', schema='escrow', type_='check')
    op.drop_column('accounts', 'fee_schedule_id', schema='escrow')
    for table in ('accounts', 'releases'):
        op.drop_column(table, 'fee_payer', schema='escrow')
    for table, column in MINOR:
        op.drop_column(table, column, schema='escrow')
    op.drop_table('fee_schedules', schema='escrow')
