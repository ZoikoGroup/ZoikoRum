"""market rules: buyer type, work country, operating entity, payment partner; fee quote on money records (closure addendum R3, R5)

Existing market rules keep their meaning: every new field starts as "any".

Revision ID: b3c4d5e6f7a9
Revises: a2b3c4d5e6f8
Create Date: 2026-12-29 20:00:00
"""
from __future__ import annotations

from alembic import op
import sqlalchemy as sa

revision = 'b3c4d5e6f7a9'
down_revision = 'a2b3c4d5e6f8'
branch_labels = None
depends_on = None

OLD = ['buyer_country', 'professional_country', 'profession', 'currency']
NEW = (('buyer_type', 20), ('work_country', 2), ('operating_entity', 200), ('payment_partner', 30))
MONEY = (('accounts', 'escrow'), ('payment_intents', 'payments'), ('payouts', 'payments'), ('invoices', 'payments'))


def upgrade() -> None:
    for column, size in NEW:
        op.add_column('market_rules', sa.Column(column, sa.String(length=size), server_default='*', nullable=False), schema='admin')
    op.drop_constraint('uq_market_rules_combination', 'market_rules', schema='admin', type_='unique')
    op.create_unique_constraint('uq_market_rules_combination', 'market_rules', OLD + [c for c, _ in NEW], schema='admin')
    op.add_column('requests', sa.Column('work_country', sa.String(length=2), nullable=True), schema='proposal')
    for table, schema in MONEY:
        op.add_column(table, sa.Column('fee_quote_id', sa.UUID(), nullable=True), schema=schema)


def downgrade() -> None:
    for table, schema in MONEY:
        op.drop_column(table, 'fee_quote_id', schema=schema)
    op.drop_column('requests', 'work_country', schema='proposal')
    # Rules that use a new field cannot be expressed without it: refuse rather than silently widen them.
    if op.get_bind().scalar(sa.text("SELECT count(*) FROM admin.market_rules WHERE " + " OR ".join(f"{c} <> '*'" for c, _ in NEW))):
        raise RuntimeError("Market rules use the newer fields; remove those rules before downgrading")
    op.drop_constraint('uq_market_rules_combination', 'market_rules', schema='admin', type_='unique')
    op.create_unique_constraint('uq_market_rules_combination', 'market_rules', OLD, schema='admin')
    for column, _ in NEW:
        op.drop_column('market_rules', column, schema='admin')
